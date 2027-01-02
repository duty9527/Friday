#!/usr/bin/env python3
"""
Standalone Google G9N9N TV Remote Daemon for Friday (`friday-tv-remote.service`).

Architecture:
  - Runs as an independent systemd user daemon completely decoupled from `friday.service`.
  - Physical TV buttons go DIRECTLY from the remote to the Xiaomi TV (:8989) over a
    persistent HTTP/1.1 Keep-Alive connection with `fast: true` (~30-50ms RTT), so
    Friday restarts, deployments, or heavy local ASR/AI workloads NEVER drop or lag TV keys.
  - Dual-mode HID input:
      1. Primary (zero-loss wakeup first key): Linux kernel `evdev` (`/dev/input/eventX`
         matching Chromecast Remote 18d1:9450) with `inotify` instant attach + `EVIOCGRAB`.
      2. Automatic fallback: BlueZ GATT `AcquireNotify` on HID `00002a4d` (attached FIRST
         before ATVV CTL/RX, cached GATT paths, deferred battery read, release-loss anti-stuck).
  - Nav key queue NEVER drops manual presses (`press`/`long_press`), caps held `repeat` at 1
    to stop cleanly on release, and coalesces bursts of same-direction taps into a single
    `count: N` fast TV request.
  - OK key supports short press vs 450ms long press with release-loss safety.
  - ATVV v1.0 16 kHz voice capture (Smart Toggle: <700ms hands-free, >=700ms PTT) forwards
    voice phase & PCM utterances to Friday over `<home>/service.sock` Unix IPC.
"""

from __future__ import annotations

import argparse
import array
import collections
import ctypes
import ctypes.util
import errno
import fcntl
import glob
import http.client
import json
import os
import re
import secrets
import shlex
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable

# Optional D-Bus / GLib imports (only required when running the live BLE daemon loop;
# pure logic classes stay importable for unit tests on any machine).
try:
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib
    try:
        from gi.repository import GLibUnix
    except Exception:
        GLibUnix = None
except Exception:
    dbus = None  # type: ignore[assignment]
    GLib = None  # type: ignore[assignment]
    GLibUnix = None


BLUEZ_SERVICE = "org.bluez"
OBJECT_MANAGER_IFACE = "org.freedesktop.DBus.ObjectManager"
PROPERTIES_IFACE = "org.freedesktop.DBus.Properties"
ADAPTER_IFACE = "org.bluez.Adapter1"
DEVICE_IFACE = "org.bluez.Device1"
GATT_CHAR_IFACE = "org.bluez.GattCharacteristic1"

ATVV_SERVICE_UUID = "ab5e0001-5a21-4f05-bc7d-af01f617b664"
ATVV_TX_UUID = "ab5e0002-5a21-4f05-bc7d-af01f617b664"
ATVV_RX_UUID = "ab5e0003-5a21-4f05-bc7d-af01f617b664"
ATVV_CTL_UUID = "ab5e0004-5a21-4f05-bc7d-af01f617b664"
HID_REPORT_UUID = "00002a4d-0000-1000-8000-00805f9b34fb"
BATTERY_LEVEL_UUID = "00002a19-0000-1000-8000-00805f9b34fb"

UDEV_RULE_PATH = "/etc/udev/rules.d/99-friday-tv-remote.rules"

# Verified against G9N9N (VID 0x18D1 PID 0x9450 fw 26.0) HID Report Map (0x2a4b)
HID_CODE_MAP: dict[int, str] = {
    0x01: "power",       # Consumer 0x019E
    0x02: "play_pause",  # Consumer 0x00CD
    0x03: "up",          # Consumer 0x0042
    0x04: "down",        # Consumer 0x0043
    0x05: "left",        # Consumer 0x0044
    0x06: "right",       # Consumer 0x0045
    0x07: "ok",          # Consumer 0x0041
    0x08: "mute",        # Consumer 0x00E2
    0x09: "voice",       # Consumer 0x0221 (Assistant / Mic)
    0x0A: "home",        # Consumer 0x0223
    0x0B: "back",        # Consumer 0x0224
    0x0C: "vol_up",      # Consumer 0x00E9
    0x0D: "vol_down",    # Consumer 0x00EA
    0x0E: "youtube",     # Consumer 0x0077
    0x0F: "netflix",     # Consumer 0x0078
    0x10: "app3",        # Consumer 0x0079
    0x11: "input",       # Consumer 0x0089 (Media Select TV -> mapped to TV Menu)
}

KEY_TO_HID_CODE: dict[str, int] = {v: k for k, v in HID_CODE_MAP.items()}

# Verified against Linux 6.12 kernel hid-input capability bitmap for Chromecast Remote 18d1:9450
EVDEV_KEY_MAP: dict[int, str] = {
    152: "power",       # KEY_COFFEE (Consumer 0x019E)
    164: "play_pause",  # KEY_PLAYPAUSE (Consumer 0x00CD)
    103: "up",          # KEY_UP (Consumer 0x0042)
    108: "down",        # KEY_DOWN (Consumer 0x0043)
    105: "left",        # KEY_LEFT (Consumer 0x0044)
    106: "right",       # KEY_RIGHT (Consumer 0x0045)
    353: "ok",          # KEY_SELECT (Consumer 0x0041)
    113: "mute",        # KEY_MUTE (Consumer 0x00E2)
    217: "voice",       # KEY_SEARCH (Consumer 0x0221)
    172: "home",        # KEY_HOMEPAGE (Consumer 0x0223)
    158: "back",        # KEY_BACK (Consumer 0x0224)
    115: "vol_up",      # KEY_VOLUMEUP (Consumer 0x00E9)
    114: "vol_down",    # KEY_VOLUMEDOWN (Consumer 0x00EA)
    588: "youtube",     # KEY_CAMERA_ACCESS_DISABLE (Consumer 0x0077)
    589: "netflix",     # KEY_CAMERA_ACCESS_TOGGLE (Consumer 0x0078)
    230: "app3",        # KEY_KBDILLUMUP (Consumer 0x0079)
    377: "input",       # KEY_TV (Consumer 0x0089)
}

# Raw USB HID Consumer Page (0x0C) usages from EV_MSC/MSC_SCAN as kernel-version-proof backup
EVDEV_MSC_SCAN_MAP: dict[int, str] = {
    0x0C019E: "power",
    0x0C00CD: "play_pause",
    0x0C0042: "up",
    0x0C0043: "down",
    0x0C0044: "left",
    0x0C0045: "right",
    0x0C0041: "ok",
    0x0C00E2: "mute",
    0x0C0221: "voice",
    0x0C0223: "home",
    0x0C0224: "back",
    0x0C00E9: "vol_up",
    0x0C00EA: "vol_down",
    0x0C0077: "youtube",
    0x0C0078: "netflix",
    0x0C0079: "app3",
    0x0C0089: "input",
}

REPEAT_KEYS = frozenset({"up", "down", "left", "right", "vol_up", "vol_down"})
DIRECTIONAL_KEYS = frozenset({"up", "down", "left", "right"})
NAV_AND_MEDIA_KEYS = frozenset({"up", "down", "left", "right", "ok", "back", "home", "menu", "play_pause"})
VOLUME_KEYS = frozenset({"vol_up", "vol_down"})

EV_SYN = 0x00
EV_KEY = 0x01
EV_MSC = 0x04
MSC_SCAN = 0x04
EVIOCGRAB = 0x40044590
INPUT_EVENT_STRUCT = struct.Struct("llHHi")

IN_ATTRIB = 0x00000004
IN_MOVED_TO = 0x00000080
IN_CREATE = 0x00000100
IN_NONBLOCK = 0o0004000
IN_CLOEXEC = 0o2000000

BUILTIN_APP_ALIASES: dict[str, list[str]] = {
    "com.bili.tv.bili_tv_app": ["bili", "bilibili", "b站", "哔哩哔哩", "bilitv"],
    "org.smarttube.stable": ["youtube", "油管", "smarttube", "yt"],
    "com.spocky.projengmenu": ["home", "桌面", "主页", "projectivy"],
    "com.huawei.himovceie": ["tvbox", "影视", "影视仓"],
}

IR_PRESET_KEYS: dict[str, tuple[int, int, int, str]] = {
    "power": (0x3C, 0xCC, 4, "电源"),
    "menu": (0x86, 0x04, 2, "菜单"),
}
DEFAULT_IR_FREQ_HZ = 38_000

IMA_INDEX_TABLE = (
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8,
)
IMA_STEP_TABLE = (
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
    598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878,
    2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
    6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
    18500, 20350, 22385, 24623, 27086, 29794, 32767,
)


def now_ms() -> int:
    return int(time.time() * 1000)


def log_info(msg: str) -> None:
    sys.stderr.write(f"[tv-remote-daemon] {msg}\n")
    sys.stderr.flush()


def atomic_write_json(path: str, payload: dict[str, Any]) -> None:
    if not path:
        return
    try:
        parent = os.path.dirname(os.path.abspath(path))
        os.makedirs(parent, mode=0o700, exist_ok=True)
        tmp = f"{path}.{os.getpid()}.{time.monotonic_ns()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        pass


def resolve_friday_home(explicit: str = "") -> str:
    for candidate in (
        explicit.strip(),
        os.environ.get("FRIDAY_HOME", "").strip(),
        os.environ.get("SUPER_AGENT_HOME", "").strip(),
    ):
        if candidate:
            return os.path.abspath(os.path.expanduser(candidate))
    home = os.path.expanduser("~")
    friday_dir = os.path.join(home, ".friday")
    if os.path.exists(friday_dir):
        return friday_dir
    legacy_dir = os.path.join(home, ".super-agent")
    if os.path.exists(legacy_dir):
        return legacy_dir
    return friday_dir


def encode_xiaomi_ir_frame(device_byte: int, func_byte: int, frames: int = 2) -> str:
    """Encode Xiaomi/Redmi TV 20-bit 4-PPM IR pulse train (matches mcp/tv-server.mjs)."""
    d = int(device_byte) & 0xFF
    f = int(func_byte) & 0xFF
    repeat = max(1, min(16, int(frames)))
    checksum = ((d >> 4) & 0xF) ^ (d & 0xF) ^ ((f >> 4) & 0xF) ^ (f & 0xF)
    value20 = (d << 12) | (f << 4) | (checksum & 0xF)
    single = [1000, 570]
    for shift in range(18, -1, -2):
        sym = (value20 >> shift) & 0x3
        single.extend((600, 570 + sym * 300))
    single.extend((600, 10510))
    pulses = single * repeat
    return ",".join(str(p) for p in pulses)


def parse_ssh_target(raw: str) -> tuple[str, str, int] | None:
    cleaned = (raw or "").strip()
    if not cleaned:
        return None
    cleaned = re.sub(r"^ssh://", "", cleaned, flags=re.IGNORECASE)
    if "=" in cleaned:
        cleaned = cleaned.split("=", 1)[1].strip()
    if "@" in cleaned:
        user, host_port = cleaned.split("@", 1)
    else:
        user, host_port = "root", cleaned
    port = 22
    host = host_port
    if ":" in host_port and not host_port.endswith("]"):
        h, p_str = host_port.rsplit(":", 1)
        if p_str.isdigit():
            host = h
            port = int(p_str)
    host = host.strip()
    user = user.strip()
    if not host or not re.fullmatch(r"[A-Za-z0-9._-]+", host) or not re.fullmatch(r"[A-Za-z0-9._-]+", user):
        return None
    return user, host, port


def resolve_app_package(raw_app: str, app_aliases: dict[str, list[str]]) -> str | None:
    query = (raw_app or "").strip()
    if not query:
        return None
    lower = query.lower()
    merged: dict[str, list[str]] = {k: list(v) for k, v in BUILTIN_APP_ALIASES.items()}
    for pkg, aliases in (app_aliases or {}).items():
        merged.setdefault(pkg, [])
        for a in aliases or []:
            if a not in merged[pkg]:
                merged[pkg].append(a)
    if query in merged:
        return query
    for pkg, aliases in merged.items():
        if any(a.lower() == lower or a.lower() in lower for a in aliases):
            return pkg
    if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+", query):
        return query
    return None


class ImaAdpcmDecoder:
    """Stateful 4-bit IMA/DVI ADPCM decoder (ATVV high-nibble-first)."""

    def __init__(self) -> None:
        self.pred = 0
        self.step_index = 0

    def reset(self, pred: int = 0, step_index: int = 0) -> None:
        self.pred = max(-32768, min(32767, int(pred)))
        self.step_index = max(0, min(88, int(step_index)))

    def decode_bytes(self, data: bytes) -> array.array:
        out = array.array("h")
        pred = self.pred
        idx = self.step_index
        idx_tbl = IMA_INDEX_TABLE
        step_tbl = IMA_STEP_TABLE
        for byte in data:
            for code in ((byte >> 4) & 0x0F, byte & 0x0F):
                step = step_tbl[idx]
                diff = step >> 3
                if code & 1:
                    diff += step >> 2
                if code & 2:
                    diff += step >> 1
                if code & 4:
                    diff += step
                if code & 8:
                    pred -= diff
                    if pred < -32768:
                        pred = -32768
                else:
                    pred += diff
                    if pred > 32767:
                        pred = 32767
                idx += idx_tbl[code]
                if idx < 0:
                    idx = 0
                elif idx > 88:
                    idx = 88
                out.append(pred)
        self.pred = pred
        self.step_index = idx
        return out


@dataclass
class NavQueueItem:
    key: str
    action: str  # 'press' | 'repeat' | 'long_press'
    long_press: bool
    enqueued_mono: float


class NavKeyQueue:
    """
    Smart navigation queue:
      - NEVER drops manual `press` or `long_press` taps (up to generous safety cap 32).
      - Caps held `repeat` items to at most 1 pending repeat so releasing D-pad stops immediately.
      - Coalesces consecutive same-direction short taps into one batch `(key, count, False)`.
    """

    MAX_MANUAL_CAP = 32
    MAX_COALESCE_COUNT = 8

    def __init__(self) -> None:
        self._items: collections.deque[NavQueueItem] = collections.deque()

    def __len__(self) -> int:
        return len(self._items)

    def clear(self) -> None:
        self._items.clear()

    def enqueue(self, key: str, action: str = "press", long_press: bool = False, now_mono: float | None = None) -> bool:
        ts = time.monotonic() if now_mono is None else now_mono
        if action == "repeat":
            # At most one pending repeat for the same key so release never overshoots.
            for existing in self._items:
                if existing.action == "repeat" and existing.key == key:
                    return False
            # Also drop repeat if manual backlog is already queued ahead.
            if len(self._items) >= 4:
                return False
            self._items.append(NavQueueItem(key=key, action="repeat", long_press=False, enqueued_mono=ts))
            return True

        # Manual press or long_press: never silently drop for small queues!
        if len(self._items) >= self.MAX_MANUAL_CAP:
            # Evict oldest repeat first if any exist; only evict manual press if completely full
            evicted = False
            for idx, item in enumerate(self._items):
                if item.action == "repeat":
                    del self._items[idx]
                    evicted = True
                    break
            if not evicted:
                self._items.popleft()
        self._items.append(NavQueueItem(key=key, action=action, long_press=long_press, enqueued_mono=ts))
        return True

    def pop_batch(self) -> tuple[str, int, bool] | None:
        if not self._items:
            return None
        first = self._items.popleft()
        count = 1
        if not first.long_press and first.key in DIRECTIONAL_KEYS:
            while (
                self._items
                and count < self.MAX_COALESCE_COUNT
                and self._items[0].key == first.key
                and not self._items[0].long_press
            ):
                self._items.popleft()
                count += 1
        return first.key, count, first.long_press


class ConfigCache:
    """Auto-reloading config loader for tv/config.json and plugins/tv-remote/config.json."""

    def __init__(self, friday_home: str) -> None:
        self.friday_home = friday_home
        self.tv_config_path = os.path.join(friday_home, "mcp", "tv", "config.json")
        self.remote_config_path = os.path.join(friday_home, "plugins", "tv-remote", "config.json")
        self._tv_mtime = -1.0
        self._tv_cfg: dict[str, Any] = {}
        self._remote_mtime = -1.0
        self._remote_cfg: dict[str, Any] = {}

    def get_tv_config(self) -> dict[str, Any]:
        try:
            st = os.stat(self.tv_config_path)
            if st.st_mtime != self._tv_mtime:
                with open(self.tv_config_path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                if isinstance(data, dict):
                    self._tv_cfg = data
                    self._tv_mtime = st.st_mtime
        except Exception:
            pass
        return self._tv_cfg

    def get_remote_config(self) -> dict[str, Any]:
        try:
            st = os.stat(self.remote_config_path)
            if st.st_mtime != self._remote_mtime:
                with open(self.remote_config_path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                if isinstance(data, dict):
                    self._remote_cfg = data
                    self._remote_mtime = st.st_mtime
        except Exception:
            pass
        return self._remote_cfg


class TvFastClient:
    """
    Dedicated low-latency TV controller with persistent HTTP/1.1 Keep-Alive connection.
    Nav & volume execute on a fast serial worker thread; slow/rare actions (power toggle,
    app launch, IR/ADB fallback) run on detached threads so they never block D-pad keys.
    """

    def __init__(
        self,
        config_cache: ConfigCache,
        repo_root: str = "",
        http_requester: Callable[[str, str, dict[str, Any] | None, float], dict[str, Any]] | None = None,
        ir_sender: Callable[[str], bool] | None = None,
    ) -> None:
        self.config_cache = config_cache
        self.repo_root = repo_root
        self._custom_http = http_requester
        self._custom_ir = ir_sender

        self._cond = threading.Condition()
        self._nav_queue = NavKeyQueue()
        self._pending_volume_delta = 0
        self._stop = False

        self._conn: http.client.HTTPConnection | None = None
        self._conn_target: tuple[str, int] | None = None
        self._conn_lock = threading.Lock()

        self._mute_lock = threading.Lock()
        self._last_mute_mono = 0.0
        self._mute_in_flight = False

        self._power_lock = threading.Lock()
        self._last_power_mono = 0.0
        self._power_in_flight = False

        self._last_app_mono = 0.0
        self._last_helper_boot_mono = 0.0
        self.last_tv_rtt_ms: int | None = None

        self._worker = threading.Thread(target=self._worker_loop, name="tv-fast-worker", daemon=True)
        self._worker.start()

    def close(self) -> None:
        with self._cond:
            self._stop = True
            self._nav_queue.clear()
            self._pending_volume_delta = 0
            self._cond.notify_all()
        self._worker.join(timeout=2.0)
        self._close_conn()

    def _close_conn(self) -> None:
        with self._conn_lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None
                self._conn_target = None

    def _request_keepalive(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        timeout_s: float = 2.5,
    ) -> dict[str, Any]:
        if self._custom_http is not None:
            return self._custom_http(method, path, body, timeout_s)

        cfg = self.config_cache.get_tv_config()
        host = str(cfg.get("tvHost") or "").strip()
        port = int(cfg.get("agentPort") or 8989)
        token = str(cfg.get("tvToken") or "").strip()
        if not host:
            raise RuntimeError("tvHost not configured in mcp/tv/config.json")

        payload = json.dumps(body, separators=(",", ":")).encode("utf-8") if body is not None else None
        headers = {
            "Host": f"{host}:{port}",
            "Connection": "keep-alive",
        }
        if token:
            headers["X-TV-Token"] = token
        if payload is not None:
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(payload))

        last_err: Exception | None = None
        for attempt in range(2):
            with self._conn_lock:
                reused = False
                if self._conn is None or self._conn_target != (host, port):
                    if self._conn is not None:
                        try:
                            self._conn.close()
                        except Exception:
                            pass
                    self._conn = http.client.HTTPConnection(host, port, timeout=timeout_s)
                    self._conn_target = (host, port)
                else:
                    reused = True
                    self._conn.timeout = timeout_s

                try:
                    self._conn.request(method, path, body=payload, headers=headers)
                    if self._conn.sock is not None:
                        try:
                            self._conn.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                        except OSError:
                            pass
                    resp = self._conn.getresponse()
                    raw = resp.read()
                    if resp.getheader("connection", "").lower() == "close":
                        self._conn.close()
                        self._conn = None
                    if resp.status >= 400:
                        raise RuntimeError(f"TV HTTP {resp.status}: {raw.decode('utf-8', 'replace')[:180]}")
                    return json.loads(raw.decode("utf-8")) if raw else {"ok": True}
                except (
                    http.client.RemoteDisconnected,
                    http.client.BadStatusLine,
                    http.client.CannotSendRequest,
                    http.client.ResponseNotReady,
                    BrokenPipeError,
                    ConnectionResetError,
                ) as exc:
                    last_err = exc
                    try:
                        if self._conn is not None:
                            self._conn.close()
                    except Exception:
                        pass
                    self._conn = None
                    if reused and attempt == 0:
                        continue
                    raise
                except Exception as exc:
                    last_err = exc
                    try:
                        if self._conn is not None:
                            self._conn.close()
                    except Exception:
                        pass
                    self._conn = None
                    raise
        raise RuntimeError(f"TV HTTP request failed: {last_err}")

    def _request_oneshot(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        timeout_s: float = 2.5,
    ) -> dict[str, Any]:
        """Dedicated one-shot HTTP request for background threads (power/app/mute)."""
        if self._custom_http is not None:
            return self._custom_http(method, path, body, timeout_s)

        cfg = self.config_cache.get_tv_config()
        host = str(cfg.get("tvHost") or "").strip()
        port = int(cfg.get("agentPort") or 8989)
        token = str(cfg.get("tvToken") or "").strip()
        if not host:
            raise RuntimeError("tvHost not configured")
        conn = http.client.HTTPConnection(host, port, timeout=timeout_s)
        try:
            payload = json.dumps(body, separators=(",", ":")).encode("utf-8") if body is not None else None
            headers = {"Host": f"{host}:{port}", "Connection": "close"}
            if token:
                headers["X-TV-Token"] = token
            if payload is not None:
                headers["Content-Type"] = "application/json"
                headers["Content-Length"] = str(len(payload))
            conn.request(method, path, body=payload, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status >= 400:
                raise RuntimeError(f"TV HTTP {resp.status}: {raw.decode('utf-8', 'replace')[:180]}")
            return json.loads(raw.decode("utf-8")) if raw else {"ok": True}
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def send_ir_key(self, key_name: str) -> bool:
        if self._custom_ir is not None:
            return self._custom_ir(key_name)
        preset = IR_PRESET_KEYS.get(key_name)
        if not preset:
            return False
        cfg = self.config_cache.get_tv_config()
        target = parse_ssh_target(str(cfg.get("irSshTarget") or ""))
        if not target:
            log_info(f"IR fallback for {key_name} skipped: irSshTarget not configured")
            return False
        user, host, port = target
        code = encode_xiaomi_ir_frame(preset[0], preset[1], preset[2])
        payload = json.dumps({"freq": DEFAULT_IR_FREQ_HZ, "code": code}, separators=(",", ":"))
        remote_cmd = f"ubus -t 3 call ir_agent play {shlex.quote(payload)}"
        cmd = [
            "ssh",
            "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=5",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "HostKeyAlgorithms=+ssh-rsa",
            "-o", "PubkeyAcceptedAlgorithms=+ssh-rsa",
            "-p", str(port),
            f"{user}@{host}",
            remote_cmd,
        ]
        try:
            proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=8.0)
            log_info(f"IR {key_name} ({preset[3]}) -> rc={proc.returncode}")
            return proc.returncode == 0
        except Exception as exc:
            log_info(f"IR {key_name} error: {exc}")
            return False

    def _bootstrap_helper_async(self, retry_key: str | None = None, long_press: bool = False) -> None:
        now = time.monotonic()
        if (now - self._last_helper_boot_mono) < 30.0:
            return
        self._last_helper_boot_mono = now
        cfg = self.config_cache.get_tv_config()
        adb_target = str(cfg.get("adbTarget") or "").strip()
        if not adb_target or not self.repo_root:
            return
        script = os.path.join(self.repo_root, "tools", "tv-root-helper", "start-helper.sh")
        helper_bin = os.path.join(self.repo_root, "tools", "tv-root-helper", "build", "friday-tv-helper")
        if not os.path.isfile(script) or not os.path.isfile(helper_bin):
            return
        try:
            proc = subprocess.run(
                ["bash", script, adb_target, helper_bin],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=12.0,
            )
            log_info(f"friday-tv-helper bootstrap rc={proc.returncode}")
            if proc.returncode == 0 and retry_key:
                body: dict[str, Any] = {
                    "action": "key",
                    "key": retry_key,
                    "count": 1,
                    "waitChangeMs": 0,
                    "fast": True,
                }
                if long_press:
                    body["longPress"] = True
                    body["durationMs"] = 800
                self._request_oneshot("POST", "/act", body, timeout_s=2.5)
        except Exception as exc:
            log_info(f"friday-tv-helper bootstrap failed: {exc}")

    def dispatch_key(self, key: str, action: str = "press", source: str = "evdev") -> None:
        k = key.strip().lower()
        rcfg = self.config_cache.get_remote_config()
        if k == "input":
            k = str(rcfg.get("inputKey") or "menu").strip().lower() or "menu"

        if k in NAV_AND_MEDIA_KEYS:
            long_press = (k == "ok" and action == "long_press")
            with self._cond:
                accepted = self._nav_queue.enqueue(k, action=action, long_press=long_press)
                if accepted:
                    self._cond.notify()
            return

        if k in VOLUME_KEYS:
            delta = 1 if k == "vol_up" else -1
            with self._cond:
                self._pending_volume_delta = max(-15, min(15, self._pending_volume_delta + delta))
                self._cond.notify()
            return

        if k == "mute":
            now = time.monotonic()
            with self._mute_lock:
                if self._mute_in_flight or (now - self._last_mute_mono) < 0.35:
                    return
                self._mute_in_flight = True
                self._last_mute_mono = now
            threading.Thread(target=self._run_toggle_mute, daemon=True).start()
            return

        if k == "youtube":
            app = str(rcfg.get("youtubeApp") or "bilibili").strip() or "bilibili"
            self._schedule_launch_app(app, "youtube")
            return

        if k == "netflix":
            app = str(rcfg.get("netflixApp") or "影视仓").strip() or "影视仓"
            self._schedule_launch_app(app, "netflix")
            return

        if k == "power":
            now = time.monotonic()
            with self._power_lock:
                if self._power_in_flight or (now - self._last_power_mono) < 1.5:
                    return
                self._power_in_flight = True
                self._last_power_mono = now
            threading.Thread(target=self._run_toggle_power, daemon=True).start()
            return

    def _schedule_launch_app(self, app: str, source_key: str) -> None:
        now = time.monotonic()
        if (now - self._last_app_mono) < 0.5:
            return
        self._last_app_mono = now
        threading.Thread(target=self._run_launch_app, args=(app, source_key), daemon=True).start()

    def _worker_loop(self) -> None:
        while True:
            batch: tuple[str, int, bool] | None = None
            vol_delta = 0
            with self._cond:
                while not self._stop and len(self._nav_queue) == 0 and self._pending_volume_delta == 0:
                    self._cond.wait(timeout=0.5)
                if self._stop:
                    return
                if self._pending_volume_delta != 0:
                    vol_delta = self._pending_volume_delta
                    self._pending_volume_delta = 0
                else:
                    batch = self._nav_queue.pop_batch()

            if vol_delta != 0:
                t0 = time.monotonic()
                try:
                    self._request_keepalive(
                        "POST",
                        "/act",
                        {"action": "set_volume", "delta": vol_delta, "showUi": True, "fast": True},
                        timeout_s=2.5,
                    )
                    rtt = int((time.monotonic() - t0) * 1000)
                    self.last_tv_rtt_ms = rtt
                    log_info(f"vol delta={vol_delta:+d} tv={rtt}ms")
                except Exception as exc:
                    log_info(f"vol delta={vol_delta:+d} failed: {exc}")
                continue

            if batch is not None:
                key, count, long_press = batch
                body: dict[str, Any] = {
                    "action": "key",
                    "key": key,
                    "count": count,
                    "intervalMs": 35,
                    "durationMs": 800 if long_press else 25,
                    "waitChangeMs": 0,
                    "fast": True,
                }
                if long_press:
                    body["longPress"] = True
                t0 = time.monotonic()
                try:
                    res = self._request_keepalive("POST", "/act", body, timeout_s=2.5)
                    rtt = int((time.monotonic() - t0) * 1000)
                    self.last_tv_rtt_ms = rtt
                    ok = bool(res.get("ok", True))
                    log_info(
                        f"key={key}{' (long)' if long_press else ''}"
                        f"{f' x{count}' if count > 1 else ''} tv={rtt}ms ok={ok}"
                    )
                    if not ok:
                        detail = str(res.get("detail") or res.get("error") or "")
                        log_info(f"key={key} rejected by TV: {detail}")
                        if key == "menu":
                            threading.Thread(target=self.send_ir_key, args=("menu",), daemon=True).start()
                            threading.Thread(target=self._bootstrap_helper_async, daemon=True).start()
                        elif long_press:
                            threading.Thread(
                                target=self._bootstrap_helper_async,
                                args=(key, True),
                                daemon=True,
                            ).start()
                except Exception as exc:
                    log_info(f"key={key} x{count} failed: {exc}")
                    # If TV is completely offline/unreachable, avoid replaying stale queued backlog
                    with self._cond:
                        if len(self._nav_queue) > 2:
                            self._nav_queue.clear()

    def _run_toggle_mute(self) -> None:
        try:
            t0 = time.monotonic()
            media = self._request_oneshot("GET", "/media", None, timeout_s=2.5)
            target_mute = not bool(media.get("muted"))
            self._request_oneshot(
                "POST",
                "/act",
                {"action": "set_volume", "mute": target_mute, "showUi": True, "fast": True},
                timeout_s=2.5,
            )
            log_info(f"mute -> muted={target_mute} tv={int((time.monotonic() - t0) * 1000)}ms")
        except Exception as exc:
            log_info(f"mute toggle failed: {exc}")
        finally:
            with self._mute_lock:
                self._mute_in_flight = False

    def _run_launch_app(self, app: str, source_key: str) -> None:
        try:
            cfg = self.config_cache.get_tv_config()
            pkg = resolve_app_package(app, cfg.get("appAliases") or {})
            if not pkg:
                log_info(f"shortcut {source_key}->{app}: unresolved package")
                return
            t0 = time.monotonic()
            res = self._request_oneshot(
                "POST",
                "/act",
                {"action": "launch_app", "package": pkg, "waitForegroundMs": 0, "settleMs": 0},
                timeout_s=3.5,
            )
            log_info(f"shortcut {source_key} -> {pkg} ok={res.get('ok')} tv={int((time.monotonic() - t0) * 1000)}ms")
        except Exception as exc:
            log_info(f"shortcut {source_key}->{app} failed: {exc}")

    def _run_toggle_power(self) -> None:
        try:
            online = False
            awake = False
            screen_off = False
            tv_service_ready = False
            try:
                st = self._request_oneshot("GET", "/status", None, timeout_s=1.5)
                online = bool(st.get("ok", True))
                awake = bool(st.get("awake"))
                screen_off = bool(st.get("screenOff"))
                tv_service_ready = bool(st.get("tvServiceReady"))
            except Exception:
                online = False

            if online and screen_off:
                res = self._request_oneshot("POST", "/act", {"action": "wake"}, timeout_s=2.5)
                log_info(f"power toggle -> wake from screenOff ok={res.get('ok')}")
                return

            if online and awake and tv_service_ready:
                try:
                    sleep_res = self._request_oneshot("POST", "/act", {"action": "sleep"}, timeout_s=3.0)
                    if sleep_res.get("ok"):
                        time.sleep(1.4)
                        try:
                            after = self._request_oneshot("GET", "/status", None, timeout_s=1.2)
                            if not bool(after.get("awake")):
                                log_info("power toggle -> native sleep verified")
                                return
                        except Exception:
                            log_info("power toggle -> native sleep verified (offline)")
                            return
                except Exception as exc:
                    log_info(f"power native sleep fallback to IR: {exc}")

            ok = self.send_ir_key("power")
            log_info(f"power toggle -> IR ok={ok} (was online={online} awake={awake})")
        except Exception as exc:
            log_info(f"power toggle failed: {exc}")
        finally:
            with self._power_lock:
                self._power_in_flight = False


class FridayVoiceIpcClient:
    """Forwards ATVV voice phases and PCM files to Friday over `<home>/service.sock`."""

    def __init__(self, friday_home: str, data_dir: str) -> None:
        self.socket_path = os.path.join(friday_home, "service.sock")
        self.data_dir = data_dir

    def _send_ipc(self, payload: dict[str, Any], timeout_s: float = 5.0) -> dict[str, Any] | None:
        if not os.path.exists(self.socket_path):
            log_info(f"Friday voice IPC skipped: {self.socket_path} not present")
            return None
        encoded = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout_s)
        try:
            sock.connect(self.socket_path)
            sock.sendall(encoded)
            chunks: list[bytes] = []
            while True:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)
                if b"\n" in data:
                    break
            raw = b"".join(chunks).split(b"\n", 1)[0]
            if not raw:
                return None
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:
            log_info(f"Friday voice IPC error ({payload.get('command')}): {exc}")
            return None
        finally:
            try:
                sock.close()
            except Exception:
                pass

    def notify_phase_async(self, phase: str, channel_id: str = "", target_id: str = "") -> None:
        msg: dict[str, Any] = {"command": "tv-remote-voice-phase", "phase": phase}
        if channel_id:
            msg["channelId"] = channel_id
        if target_id:
            msg["targetId"] = target_id
        threading.Thread(target=self._send_ipc, args=(msg, 3.0), daemon=True).start()

    def submit_utterance_async(
        self,
        pcm_bytes: bytes,
        sample_rate: int,
        duration_ms: int,
        mode: str,
        frames: int,
        sync_count: int,
        sync_exact: int,
        sync_resyncs: int,
        channel_id: str = "",
        target_id: str = "",
    ) -> None:
        os.makedirs(self.data_dir, mode=0o700, exist_ok=True)
        fname = f"voice-{now_ms()}-{secrets.token_hex(4)}.pcm"
        pcm_path = os.path.join(self.data_dir, fname)
        tmp_path = pcm_path + ".tmp"
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(pcm_bytes)
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, pcm_path)

        msg: dict[str, Any] = {
            "command": "tv-remote-voice-utterance",
            "pcmPath": pcm_path,
            "sampleRate": sample_rate,
            "durationMs": duration_ms,
            "mode": mode,
            "frames": frames,
            "syncCount": sync_count,
            "syncExact": sync_exact,
            "syncResyncs": sync_resyncs,
        }
        if channel_id:
            msg["channelId"] = channel_id
        if target_id:
            msg["targetId"] = target_id

        def _deliver() -> None:
            resp = self._send_ipc(msg, timeout_s=15.0)
            if resp is None or not resp.get("ok"):
                # Clean up temp PCM if Friday wasn't running to consume it
                try:
                    if os.path.exists(pcm_path):
                        os.unlink(pcm_path)
                except OSError:
                    pass
                log_info(f"Friday voice utterance handoff failed (resp={resp})")

        threading.Thread(target=_deliver, daemon=True).start()


def parse_evdev_chunk(
    raw: bytes,
    last_msc_scan: int | None = None,
) -> tuple[list[tuple[str, int]], int | None]:
    """
    Parse raw bytes read from a Linux `/dev/input/eventX` fd into `(key_name, value)` pairs
    where value is 1 (down), 0 (up), or 2 (kernel repeat).
    """
    events: list[tuple[str, int]] = []
    sz = INPUT_EVENT_STRUCT.size
    n = len(raw) // sz
    scan = last_msc_scan
    for i in range(n):
        _sec, _usec, ev_type, ev_code, ev_val = INPUT_EVENT_STRUCT.unpack_from(raw, i * sz)
        if ev_type == EV_MSC and ev_code == MSC_SCAN:
            scan = int(ev_val) & 0xFFFFFFFF
        elif ev_type == EV_KEY:
            key_name = EVDEV_KEY_MAP.get(ev_code)
            if not key_name and scan is not None:
                key_name = EVDEV_MSC_SCAN_MAP.get(scan)
            if key_name:
                events.append((key_name, int(ev_val)))
        elif ev_type == EV_SYN:
            scan = None
    return events, scan


def find_chromecast_evdev_paths(target_mac: str = "") -> list[str]:
    """Find `/dev/input/event*` nodes belonging to Chromecast Remote (18d1:9450)."""
    matches: list[str] = []
    want_mac = target_mac.strip().lower()
    for dev_dir in sorted(glob.glob("/sys/class/input/event*/device")):
        try:
            vendor = open(os.path.join(dev_dir, "id", "vendor"), "r", encoding="utf-8").read().strip().lower()
            product = open(os.path.join(dev_dir, "id", "product"), "r", encoding="utf-8").read().strip().lower()
            name = open(os.path.join(dev_dir, "name"), "r", encoding="utf-8").read().strip().lower()
            uniq = ""
            uniq_path = os.path.join(dev_dir, "uniq")
            if os.path.exists(uniq_path):
                uniq = open(uniq_path, "r", encoding="utf-8").read().strip().lower()
        except Exception:
            continue
        is_g9n9n = (vendor == "18d1" and product == "9450") or ("chromecast remote" in name)
        if not is_g9n9n:
            continue
        if want_mac and uniq and uniq != want_mac:
            continue
        ev_name = os.path.basename(os.path.dirname(dev_dir))
        matches.append(os.path.join("/dev/input", ev_name))
    return matches


class RemoteKeyStateMachine:
    """
    Pure, timer-injectable state machine for key down/up, OK 450ms long press,
    D-pad/volume repeat, and GATT missed-release anti-stuck recovery.
    """

    def __init__(
        self,
        on_key: Callable[[str, str], None],
        on_voice_down: Callable[[], None],
        on_voice_up: Callable[[], None],
        is_voice_active: Callable[[], bool],
        on_voice_cancel: Callable[[str], None],
        schedule_timer: Callable[[int, Callable[[], bool]], Any],
        cancel_timer: Callable[[Any], None],
        now_mono: Callable[[], float] = time.monotonic,
        ok_long_press_ms: int = 450,
        repeat_delay_ms: int = 380,
        repeat_interval_ms: int = 115,
    ) -> None:
        self.on_key = on_key
        self.on_voice_down = on_voice_down
        self.on_voice_up = on_voice_up
        self.is_voice_active = is_voice_active
        self.on_voice_cancel = on_voice_cancel
        self._schedule_timer = schedule_timer
        self._cancel_timer = cancel_timer
        self._now = now_mono
        self.ok_long_press_ms = max(250, int(ok_long_press_ms))
        self.repeat_delay_ms = max(150, int(repeat_delay_ms))
        self.repeat_interval_ms = max(60, int(repeat_interval_ms))

        self.pressed_keys: dict[str, float] = {}
        self.repeat_timers: dict[str, Any] = {}
        self.ok_long_timer: Any = None
        self.ok_long_fired = False
        self.last_key_at_ms: int | None = None

    def reset(self) -> None:
        for tid in list(self.repeat_timers.values()):
            self._cancel_timer(tid)
        self.repeat_timers.clear()
        if self.ok_long_timer is not None:
            self._cancel_timer(self.ok_long_timer)
            self.ok_long_timer = None
        self.ok_long_fired = False
        self.pressed_keys.clear()

    def handle_key_down(self, key: str) -> None:
        now = self._now()
        self.last_key_at_ms = now_ms()
        self.pressed_keys[key] = now

        if key == "voice":
            self.on_voice_down()
            return

        if key == "back" and self.is_voice_active():
            self.pressed_keys.pop("voice", None)
            self.on_voice_cancel("back_key")
            return

        if key == "ok":
            if self.ok_long_timer is not None:
                self._cancel_timer(self.ok_long_timer)
                self.ok_long_timer = None
            self.ok_long_fired = False
            self.ok_long_timer = self._schedule_timer(self.ok_long_press_ms, self._on_ok_long_timeout)
            return

        self.on_key(key, "press")
        if key in REPEAT_KEYS:
            self._stop_repeat(key)
            self.repeat_timers[key] = self._schedule_timer(
                self.repeat_delay_ms,
                lambda k=key: self._on_repeat_delay(k),
            )

    def handle_key_up(self, key: str) -> None:
        self.pressed_keys.pop(key, None)

        if key == "voice":
            self.on_voice_up()
            return

        if key == "ok":
            was_long = self.ok_long_fired
            if self.ok_long_timer is not None:
                self._cancel_timer(self.ok_long_timer)
                self.ok_long_timer = None
            self.ok_long_fired = False
            if not was_long:
                self.on_key("ok", "press")
            return

        if key in REPEAT_KEYS:
            self._stop_repeat(key)

    def process_gatt_hid_report(self, data: bytes) -> None:
        """
        Process raw G9N9N GATT HID report bytes (fallback mode when evdev is unavailable).
        Includes anti-stuck recovery for dropped BLE release `[0x00]` packets.
        """
        if not data:
            return
        now = self._now()
        new_keys = {HID_CODE_MAP[b] for b in data if b != 0 and b in HID_CODE_MAP}

        # Clear stale held non-voice/non-repeat keys if a previous release packet was lost
        for stale_key in list(self.pressed_keys.keys()):
            if stale_key not in ("voice",) and stale_key not in REPEAT_KEYS:
                if (now - self.pressed_keys[stale_key]) >= 2.5:
                    if stale_key == "ok" and self.ok_long_timer is not None:
                        self._cancel_timer(self.ok_long_timer)
                        self.ok_long_timer = None
                    self.pressed_keys.pop(stale_key, None)

        # Detect repeated same-key press after a dropped [0x00] release report
        re_pressed: set[str] = set()
        for k in new_keys:
            if k in self.pressed_keys:
                held_s = now - self.pressed_keys[k]
                if k == "voice" and held_s >= 0.45:
                    re_pressed.add(k)
                elif k not in REPEAT_KEYS and k != "voice" and held_s >= 0.14:
                    re_pressed.add(k)

        for k in sorted(re_pressed):
            self.handle_key_up(k)

        prev_keys = set(self.pressed_keys.keys())
        down_keys = new_keys - prev_keys
        up_keys = prev_keys - new_keys

        for k in sorted(down_keys):
            self.handle_key_down(k)
        for k in sorted(up_keys):
            self.handle_key_up(k)

    def _on_ok_long_timeout(self) -> bool:
        self.ok_long_timer = None
        if "ok" in self.pressed_keys:
            self.ok_long_fired = True
            self.on_key("ok", "long_press")
        return False

    def _stop_repeat(self, key: str) -> None:
        tid = self.repeat_timers.pop(key, None)
        if tid is not None:
            self._cancel_timer(tid)

    def _on_repeat_delay(self, key: str) -> bool:
        self.repeat_timers.pop(key, None)
        if key not in self.pressed_keys:
            return False
        self.on_key(key, "repeat")
        self.repeat_timers[key] = self._schedule_timer(
            self.repeat_interval_ms,
            lambda k=key: self._on_repeat_tick(k),
        )
        return False

    def _on_repeat_tick(self, key: str) -> bool:
        if key not in self.pressed_keys:
            self.repeat_timers.pop(key, None)
            return False
        self.on_key(key, "repeat")
        return True


class StandaloneTvRemoteDaemon:
    """Complete standalone daemon uniting evdev/GATT HID, ATVV voice, TV fast client, and Friday IPC."""

    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.friday_home = resolve_friday_home(args.home or "")
        self.repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
        self.data_dir = os.path.join(self.friday_home, "plugins", "tv-remote")
        os.makedirs(self.data_dir, mode=0o700, exist_ok=True)

        self.config_cache = ConfigCache(self.friday_home)
        rcfg = self.config_cache.get_remote_config()

        self.target_mac = (args.mac or str(rcfg.get("mac") or "")).strip().upper()
        self.voice_lock_file = os.path.join(self.data_dir, "ble-voice.lock")
        self.laifen_state_file = os.path.join(self.friday_home, "plugins", "laifen", "watch-state.json")
        self.state_file = os.path.join(self.data_dir, "daemon-state.json")
        self.legacy_bridge_state_file = os.path.join(self.data_dir, "bridge-state.json")
        self.lock_path = os.path.join(self.data_dir, "daemon.lock")
        self.lock_fd: int | None = None

        self.lecup_bin = (args.lecup_bin or "/usr/local/bin/friday-ble-lecup").strip()
        self.hold_threshold_ms = max(250, int(rcfg.get("holdThresholdMs") or args.hold_threshold_ms))
        self.max_handsfree_ms = max(10_000, int(rcfg.get("maxHandsfreeMs") or args.max_handsfree_ms))
        self.max_ptt_ms = max(5_000, int(rcfg.get("maxPttMs") or args.max_ptt_ms))
        ok_long_ms = max(250, int(rcfg.get("okLongPressMs") or args.ok_long_press_ms))
        repeat_delay_ms = max(150, int(rcfg.get("repeatDelayMs") or args.repeat_delay_ms))
        repeat_interval_ms = max(60, int(rcfg.get("repeatIntervalMs") or args.repeat_interval_ms))

        self.tv_client = TvFastClient(self.config_cache, repo_root=self.repo_root)
        self.voice_ipc = FridayVoiceIpcClient(self.friday_home, self.data_dir)

        self.bus = dbus.SystemBus()
        self.loop = GLib.MainLoop()
        self.stopping = False

        self.device_path: str | None = None
        self.device_mac: str = self.target_mac
        self.device_name: str = ""
        self.connected = False
        self.battery_level: int | None = None
        self.atvv_version: str = "1.0"
        self.sample_rate: int = 16000
        self.bytes_per_frame: int = 240

        # Cached GATT paths so reconnects skip GetManagedObjects() round-trips
        self.tx_path: str | None = None
        self.rx_path: str | None = None
        self.ctl_path: str | None = None
        self.hid_path: str | None = None
        self.batt_path: str | None = None

        self.rx_fd: int | None = None
        self.ctl_fd: int | None = None
        self.hid_fd: int | None = None
        self.gatt_watches: list[int] = []
        self.receivers: list[Any] = []
        self.attach_retry_timer_id: int | None = None
        self.attach_retry_count = 0
        self.batt_read_timer_id: int | None = None
        self.evdev_fallback_timer_id: int | None = None
        self.attached = False
        self.last_zombie_disconnect_mono = 0.0
        self.consecutive_zombie_flushes = 0
        self.last_adapter_reset_mono = 0.0
        self.lecup_voice_applied = False
        self.adapter_power_timer_id: int | None = None
        self.adapter_power_restore_path: str | None = None

        # Linux evdev primary input state
        self.evdev_fd: int | None = None
        self.evdev_path: str = ""
        self.evdev_watch_id: int | None = None
        self.evdev_last_msc_scan: int | None = None
        self.evdev_expected = os.path.exists(UDEV_RULE_PATH)
        self.inotify_fd: int | None = None
        self.inotify_watch_id: int | None = None
        self._libc: ctypes.CDLL | None = None

        self.keys = RemoteKeyStateMachine(
            on_key=self._on_dispatch_key,
            on_voice_down=self._on_voice_key_down,
            on_voice_up=self._on_voice_key_up,
            is_voice_active=lambda: self.voice_state in ("hands_free", "pressed_starting", "ptt_holding"),
            on_voice_cancel=self._cancel_voice,
            schedule_timer=lambda ms, cb: GLib.timeout_add(ms, cb),
            cancel_timer=self._glib_remove_source,
            ok_long_press_ms=ok_long_ms,
            repeat_delay_ms=repeat_delay_ms,
            repeat_interval_ms=repeat_interval_ms,
        )

        # Voice state machine
        self.voice_state = "idle"
        self.voice_down_mono = 0.0
        self.voice_handsfree_at_mono = 0.0
        self.voice_auto_reopens = 0
        self.voice_mic_opened = False
        self.voice_open_retries = 0
        self.voice_stream_id = 0
        self.voice_mode_label = "ptt"
        self.voice_decoder = ImaAdpcmDecoder()
        self.voice_samples = array.array("h")
        self.voice_rx_frames = 0
        self.voice_rx_frame_bytes = 0
        self.voice_sync_count = 0
        self.voice_sync_exact = 0
        self.voice_sync_resyncs = 0
        self.voice_pending_syncs: dict[int, tuple[int, int]] = {}
        self.voice_last_rx_mono = 0.0
        self.voice_saw_speech = False
        self.voice_last_speech_mono = 0.0

        self.voice_open_timer_id: int | None = None
        self.voice_reopen_timer_id: int | None = None
        self.voice_hold_timer_id: int | None = None
        self.voice_extend_timer_id: int | None = None
        self.voice_max_timer_id: int | None = None
        self.voice_finish_timer_id: int | None = None
        self.voice_watchdog_timer_id: int | None = None

        self.last_voice_at: int | None = None

    def _glib_remove_source(self, tid: Any) -> None:
        if tid is not None:
            try:
                GLib.source_remove(tid)
            except Exception:
                pass

    def _cancel_timer(self, attr: str) -> None:
        tid = getattr(self, attr, None)
        if tid is not None:
            self._glib_remove_source(tid)
            setattr(self, attr, None)

    def _cancel_voice_timers(self) -> None:
        for attr in (
            "voice_open_timer_id",
            "voice_reopen_timer_id",
            "voice_hold_timer_id",
            "voice_extend_timer_id",
            "voice_max_timer_id",
            "voice_finish_timer_id",
            "voice_watchdog_timer_id",
        ):
            self._cancel_timer(attr)

    def _acquire_daemon_lock(self) -> bool:
        fd = os.open(self.lock_path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            return False
        os.ftruncate(fd, 0)
        os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        self.lock_fd = fd
        return True

    def _release_daemon_lock(self) -> None:
        if self.lock_fd is not None:
            try:
                fcntl.flock(self.lock_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(self.lock_fd)
            except OSError:
                pass
            self.lock_fd = None

    def _input_source_label(self) -> str:
        if self.evdev_fd is not None:
            return "evdev"
        if self.hid_fd is not None:
            return "gatt"
        return "none"

    def _flush_state(self) -> None:
        payload = {
            "pid": os.getpid(),
            "mode": "standalone",
            "inputSource": self._input_source_label(),
            "evdevPath": self.evdev_path or None,
            "mac": self.device_mac,
            "name": self.device_name,
            "connected": self.connected,
            "attached": self.attached or (self.evdev_fd is not None),
            "battery": self.battery_level,
            "atvvVersion": self.atvv_version,
            "sampleRate": self.sample_rate,
            "voiceState": self.voice_state,
            "lastKeyAt": self.keys.last_key_at_ms,
            "lastVoiceAt": self.last_voice_at,
            "lastTvRttMs": self.tv_client.last_tv_rtt_ms,
            "updatedAt": now_ms(),
        }
        atomic_write_json(self.state_file, payload)
        atomic_write_json(self.legacy_bridge_state_file, payload)

    def _on_dispatch_key(self, key: str, action: str) -> None:
        self.tv_client.dispatch_key(key, action=action, source=self._input_source_label())

    # ── Linux evdev + inotify (zero-loss wakeup first key) ──────────────────

    def _setup_inotify(self) -> None:
        try:
            libc_name = ctypes.util.find_library("c") or "libc.so.6"
            libc = ctypes.CDLL(libc_name, use_errno=True)
            ifd = libc.inotify_init1(IN_NONBLOCK | IN_CLOEXEC)
            if ifd < 0:
                return
            wd = libc.inotify_add_watch(ifd, b"/dev/input", IN_CREATE | IN_ATTRIB | IN_MOVED_TO)
            if wd < 0:
                os.close(ifd)
                return
            self._libc = libc
            self.inotify_fd = ifd
            self.inotify_watch_id = GLib.io_add_watch(
                ifd,
                GLib.IO_IN | GLib.IO_ERR | GLib.IO_HUP,
                self._on_inotify_io,
            )
            log_info("Watching /dev/input via inotify for instant Chromecast Remote evdev attach")
        except Exception as exc:
            log_info(f"inotify unavailable ({exc}); will probe evdev on BlueZ connect")

    def _on_inotify_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_ERR | GLib.IO_HUP):
            return False
        try:
            while True:
                data = os.read(fd, 4096)
                if not data:
                    break
        except BlockingIOError:
            pass
        except OSError:
            pass
        if not self.stopping and self.evdev_fd is None:
            self._try_attach_evdev()
        return True

    def _close_evdev(self) -> None:
        if self.evdev_watch_id is not None:
            self._glib_remove_source(self.evdev_watch_id)
            self.evdev_watch_id = None
        if self.evdev_fd is not None:
            try:
                fcntl.ioctl(self.evdev_fd, EVIOCGRAB, 0)
            except OSError:
                pass
            try:
                os.close(self.evdev_fd)
            except OSError:
                pass
            self.evdev_fd = None
        self.evdev_path = ""
        self.evdev_last_msc_scan = None

    def _close_gatt_hid_only(self) -> None:
        if self.hid_fd is not None:
            try:
                os.close(self.hid_fd)
            except OSError:
                pass
            self.hid_fd = None

    def _try_attach_evdev(self) -> bool:
        if self.evdev_fd is not None:
            return True
        candidates = find_chromecast_evdev_paths(self.target_mac)
        for path in candidates:
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
            except PermissionError:
                continue
            except OSError:
                continue
            grabbed = False
            try:
                fcntl.ioctl(fd, EVIOCGRAB, 1)
                grabbed = True
            except OSError:
                pass
            self.evdev_fd = fd
            self.evdev_path = path
            self.evdev_expected = True
            self.evdev_last_msc_scan = None
            self._cancel_timer("evdev_fallback_timer_id")
            self.evdev_watch_id = GLib.io_add_watch(
                fd,
                GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR,
                self._on_evdev_io,
            )
            # Release GATT HID AcquireNotify if we upgraded live from fallback -> evdev
            if self.hid_fd is not None:
                log_info("Upgraded from GATT HID fallback to kernel evdev; releasing GATT HID notify FD")
                self._detach_gatt("upgrade_to_evdev")
                if self.connected:
                    self._attach_gatt()
            log_info(f"Attached kernel evdev input: {path} (grabbed={grabbed})")
            self._flush_state()
            return True
        return False

    def _on_evdev_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            log_info(f"evdev input closed ({self.evdev_path})")
            self._close_evdev()
            self.keys.reset()
            self._flush_state()
            return False
        try:
            raw = os.read(fd, INPUT_EVENT_STRUCT.size * 32)
        except BlockingIOError:
            return True
        except OSError as exc:
            if exc.errno in (errno.ENODEV, errno.EBADF):
                log_info(f"evdev device removed ({self.evdev_path})")
                self._close_evdev()
                self.keys.reset()
                self._flush_state()
                return False
            return True
        if not raw:
            return True
        events, self.evdev_last_msc_scan = parse_evdev_chunk(raw, self.evdev_last_msc_scan)
        for key_name, val in events:
            if val == 1:
                self.keys.handle_key_down(key_name)
            elif val == 0:
                self.keys.handle_key_up(key_name)
            # Ignore val == 2 (kernel autorepeat); RemoteKeyStateMachine handles tuned repeat
        return True

    # ── BLE Connection Profile & Laifen yield ───────────────────────────────

    def _adapter_dev_id(self) -> str:
        if self.device_path:
            adapter = os.path.basename(os.path.dirname(self.device_path))
            if adapter.startswith("hci") and adapter[3:].isdigit():
                return adapter[3:]
        return "0"

    def _set_ble_conn_profile(self, mode: str) -> bool:
        if not self.lecup_bin or not self.device_mac or not self.connected:
            return False
        if not os.access(self.lecup_bin, os.X_OK):
            return False
        try:
            proc = subprocess.run(
                [self.lecup_bin, mode, self.device_mac, self._adapter_dev_id()],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=0.35,
            )
            if proc.returncode == 0:
                if mode == "voice":
                    self.lecup_voice_applied = True
                log_info(f"BLE LE connection profile -> {mode} ({self.device_mac})")
                return True
            detail = (proc.stderr or proc.stdout or "").strip()
            log_info(f"BLE LE connection profile {mode} skipped (rc={proc.returncode}): {detail}")
            return False
        except Exception as exc:
            log_info(f"BLE LE connection profile {mode} error: {exc}")
            return False

    def _signal_laifen_watcher(self) -> None:
        if not self.laifen_state_file or not os.path.exists(self.laifen_state_file):
            return
        try:
            with open(self.laifen_state_file, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            pid = int(data.get("pid") or 0)
            if pid > 1 and pid != os.getpid():
                os.kill(pid, signal.SIGUSR1)
        except Exception:
            pass

    def _acquire_voice_ble_lock(self) -> None:
        try:
            os.makedirs(self.data_dir, mode=0o700, exist_ok=True)
            with open(self.voice_lock_file, "w", encoding="utf-8") as fh:
                fh.write(f"g9n9n-voice pid={os.getpid()} ts={now_ms()}\n")
        except Exception:
            pass
        self._signal_laifen_watcher()

    def _release_voice_ble_lock(self) -> None:
        try:
            if os.path.exists(self.voice_lock_file):
                os.unlink(self.voice_lock_file)
        except Exception:
            pass
        self._signal_laifen_watcher()

    # ── BlueZ discovery & GATT attachment ───────────────────────────────────

    def _get_managed_objects(self) -> dict[str, dict[str, dict[str, Any]]]:
        mgr = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, "/"), OBJECT_MANAGER_IFACE)
        return mgr.GetManagedObjects()

    def _matches_device(self, props: dict[str, Any]) -> bool:
        addr = str(props.get("Address") or "").upper()
        if self.target_mac:
            return addr == self.target_mac
        if not bool(props.get("Paired", False)):
            return False
        uuids = [str(u).lower() for u in (props.get("UUIDs") or [])]
        name = str(props.get("Name") or props.get("Alias") or "").lower()
        modalias = str(props.get("Modalias") or "").lower()
        if ATVV_SERVICE_UUID in uuids:
            return True
        if "v18d1p9450" in modalias:
            return True
        if "chromecast remote" in name or "google tv" in name:
            return True
        return False

    def _locate_device(self) -> tuple[str | None, dict[str, Any] | None]:
        objs = self._get_managed_objects()
        for path, ifaces in objs.items():
            if DEVICE_IFACE not in ifaces:
                continue
            props = dict(ifaces[DEVICE_IFACE])
            if self._matches_device(props):
                return str(path), props
        return None, None

    def _detach_gatt(self, reason: str = "") -> None:
        self._cancel_timer("attach_retry_timer_id")
        self._cancel_timer("batt_read_timer_id")
        self._cancel_timer("evdev_fallback_timer_id")
        if self.evdev_fd is None:
            self.keys.reset()
        self.lecup_voice_applied = False
        for wid in self.gatt_watches:
            self._glib_remove_source(wid)
        self.gatt_watches.clear()
        for attr in ("rx_fd", "ctl_fd", "hid_fd"):
            fd = getattr(self, attr, None)
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
                setattr(self, attr, None)
        self.attached = False
        if self.voice_state != "idle":
            self._finalize_voice_on_disconnect(reason or "disconnected")

    def _schedule_attach_retry(self, err_msg: str) -> None:
        self._detach_gatt()
        self.attach_retry_count += 1
        is_zombie = (
            ("Not connected" in err_msg)
            or ("NoReply" in err_msg)
            or ("Notify acquired" in err_msg)
        )
        if is_zombie and self.attach_retry_count >= 2 and self.device_path:
            now_mono = time.monotonic()
            if (now_mono - self.last_zombie_disconnect_mono) > 10.0:
                if (now_mono - self.last_zombie_disconnect_mono) <= 95.0:
                    self.consecutive_zombie_flushes += 1
                else:
                    self.consecutive_zombie_flushes = 1
                self.last_zombie_disconnect_mono = now_mono

                if self.consecutive_zombie_flushes >= 2 and (now_mono - self.last_adapter_reset_mono) > 90.0:
                    adapter_path = os.path.dirname(self.device_path)
                    if adapter_path.startswith("/org/bluez/hci"):
                        self.last_adapter_reset_mono = now_mono
                        self.consecutive_zombie_flushes = 0
                        log_info(f"Repeated stale ATT zombie loop on {adapter_path}; power-cycling adapter for 1s")
                        try:
                            aprops = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, adapter_path), PROPERTIES_IFACE)
                            aprops.Set(ADAPTER_IFACE, "Powered", dbus.Boolean(False, variant_level=1))
                            self._cancel_timer("adapter_power_timer_id")
                            self.adapter_power_restore_path = adapter_path
                            self.adapter_power_timer_id = GLib.timeout_add(
                                1000, self._power_on_adapter_cb, adapter_path
                            )
                        except Exception as exc:
                            log_info(f"Adapter power-off failed: {exc}")
                        self.connected = False
                        self.attach_retry_count = 0
                        self._flush_state()
                        return

                log_info(
                    f"Detected stale BlueZ Connected=True with dead ATT bearer "
                    f"(streak={self.consecutive_zombie_flushes}); flushing via Disconnect()"
                )
                try:
                    dev = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.device_path), DEVICE_IFACE)
                    dev.Disconnect(timeout=3)
                except Exception as exc:
                    log_info(f"Zombie Disconnect() note: {exc}")
                self.connected = False
                self.attach_retry_count = 0
                self._flush_state()
                return

        delays = (250, 600, 1500, 3000, 5000, 10000)
        delay_ms = delays[min(self.attach_retry_count - 1, len(delays) - 1)]
        if self.attach_retry_count <= 4 or self.attach_retry_count % 6 == 0:
            log_info(f"GATT attach retry #{self.attach_retry_count} in {delay_ms}ms ({err_msg})")
        self._cancel_timer("attach_retry_timer_id")
        self.attach_retry_timer_id = GLib.timeout_add(delay_ms, self._retry_attach_cb)

    def _power_on_adapter_cb(self, adapter_path: str) -> bool:
        self.adapter_power_timer_id = None
        self.adapter_power_restore_path = None
        try:
            aprops = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, adapter_path), PROPERTIES_IFACE)
            aprops.Set(ADAPTER_IFACE, "Powered", dbus.Boolean(True, variant_level=1))
            log_info(f"Powered {adapter_path} back on after zombie HCI reset")
        except Exception as exc:
            log_info(f"Adapter power-on failed: {exc}")
        return False

    def _retry_attach_cb(self) -> bool:
        self.attach_retry_timer_id = None
        if not self.stopping and self.connected:
            self._attach_gatt()
        return False

    def _discover_gatt_paths(self) -> bool:
        if self.tx_path and self.rx_path and self.ctl_path and self.hid_path:
            return True
        if not self.device_path:
            return False
        objs = self._get_managed_objects()
        prefix = self.device_path + "/"
        for path, ifaces in sorted(objs.items()):
            sp = str(path)
            if not sp.startswith(prefix) or GATT_CHAR_IFACE not in ifaces:
                continue
            uuid = str(ifaces[GATT_CHAR_IFACE].get("UUID") or "").lower()
            if uuid == ATVV_TX_UUID:
                self.tx_path = sp
            elif uuid == ATVV_RX_UUID:
                self.rx_path = sp
            elif uuid == ATVV_CTL_UUID:
                self.ctl_path = sp
            elif uuid == HID_REPORT_UUID and not self.hid_path:
                self.hid_path = sp
            elif uuid == BATTERY_LEVEL_UUID:
                self.batt_path = sp
        return bool(self.hid_path and self.tx_path and self.rx_path and self.ctl_path)

    def _attach_gatt(self) -> None:
        if self.stopping or not self.device_path or not self.connected:
            return
        self._detach_gatt()

        # First attempt zero-loss kernel evdev attach
        evdev_ready = self._try_attach_evdev()

        try:
            if not self._discover_gatt_paths():
                self._schedule_attach_retry("missing GATT chars")
                return
        except Exception as exc:
            self._schedule_attach_retry(str(exc))
            return

        need_gatt_hid = (not evdev_ready) and (not self.evdev_expected)
        try:
            # In GATT fallback mode, acquire HID FIRST (before CTL/RX and before battery read)
            # to minimize wakeup first-key race window.
            if need_gatt_hid and self.hid_path:
                hid_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.hid_path), GATT_CHAR_IFACE)
                self.hid_fd = hid_char.AcquireNotify(dbus.Dictionary({}, signature="sv"), timeout=5)[0].take()
                self.gatt_watches.append(
                    GLib.io_add_watch(self.hid_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_hid_io)
                )

            ctl_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.ctl_path), GATT_CHAR_IFACE)
            rx_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.rx_path), GATT_CHAR_IFACE)
            self.ctl_fd = ctl_char.AcquireNotify(dbus.Dictionary({}, signature="sv"), timeout=5)[0].take()
            self.rx_fd = rx_char.AcquireNotify(dbus.Dictionary({}, signature="sv"), timeout=5)[0].take()
        except Exception as exc:
            # Clear cached paths in case BlueZ re-enumerated handles
            self.tx_path = self.rx_path = self.ctl_path = self.hid_path = self.batt_path = None
            self._schedule_attach_retry(str(exc))
            return

        self.gatt_watches.append(GLib.io_add_watch(self.ctl_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_ctl_io))
        self.gatt_watches.append(GLib.io_add_watch(self.rx_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_rx_io))
        self.attached = True
        self.attach_retry_count = 0
        self.consecutive_zombie_flushes = 0

        # If evdev is expected (udev rule present) but hasn't appeared yet, arm a 1.5s fallback guard
        if self.evdev_expected and self.evdev_fd is None and self.hid_fd is None:
            self._cancel_timer("evdev_fallback_timer_id")
            self.evdev_fallback_timer_id = GLib.timeout_add(1500, self._on_evdev_fallback_timeout)

        # Query ATVV capabilities (v1.0, 8k+16k ADPCM, On-request model=0x00)
        self._write_tx([0x0A, 0x01, 0x00, 0x00, 0x03, 0x00])
        # Apply 7.5ms / Latency=0 / Timeout=8000ms profile once per BLE connection
        self._set_ble_conn_profile("voice")

        # Defer battery read by 1.5s so it NEVER delays wakeup key attachment
        if self.batt_path:
            self._cancel_timer("batt_read_timer_id")
            self.batt_read_timer_id = GLib.timeout_add(1500, self._read_battery_cb)

        self._flush_state()
        log_info(
            f"Attached to {self.device_mac} ({self.device_name}) input={self._input_source_label()} "
            f"battery={self.battery_level}%"
        )

    def _on_evdev_fallback_timeout(self) -> bool:
        self.evdev_fallback_timer_id = None
        if self.stopping or not self.connected or self.evdev_fd is not None or self.hid_fd is not None:
            return False
        if self._try_attach_evdev():
            return False
        if self.hid_path:
            try:
                hid_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.hid_path), GATT_CHAR_IFACE)
                self.hid_fd = hid_char.AcquireNotify(dbus.Dictionary({}, signature="sv"), timeout=5)[0].take()
                self.gatt_watches.append(
                    GLib.io_add_watch(self.hid_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_hid_io)
                )
                log_info("evdev not available after 1.5s; fell back to GATT HID AcquireNotify")
                self._flush_state()
            except Exception as exc:
                log_info(f"GATT HID fallback attach failed: {exc}")
        return False

    def _read_battery_cb(self) -> bool:
        self.batt_read_timer_id = None
        if self.stopping or not self.connected or not self.batt_path:
            return False
        try:
            bchar = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.batt_path), GATT_CHAR_IFACE)
            raw = bytes(int(b) & 0xFF for b in bchar.ReadValue(dbus.Dictionary({}, signature="sv"), timeout=2))
            if raw:
                self.battery_level = int(raw[0])
                self._flush_state()
        except Exception:
            pass
        return False

    def _write_tx(self, payload: list[int]) -> bool:
        if not self.tx_path or not self.connected:
            return False
        try:
            tx_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.tx_path), GATT_CHAR_IFACE)
            arr = dbus.Array([dbus.Byte(b & 0xFF) for b in payload], signature="y")
            tx_char.WriteValue(arr, dbus.Dictionary({"type": dbus.String("command")}, signature="sv"), timeout=3)
            return True
        except Exception as exc:
            log_info(f"ATVV TX write {bytes(payload).hex()} failed: {exc}")
            return False

    # ── BlueZ D-Bus signal handlers ─────────────────────────────────────────

    def _on_device_disconnected_signal(self, reason: Any, message: Any, path: str | None = None) -> None:
        if self.stopping or not path or (self.device_path and str(path) != self.device_path):
            return
        log_info(f"BlueZ Disconnected signal: reason={reason} message={message}")

    def _on_properties_changed(
        self,
        interface: str,
        changed: dict[str, Any],
        _invalidated: Any,
        path: str | None = None,
    ) -> None:
        if self.stopping or interface != DEVICE_IFACE or not path:
            return
        spath = str(path)
        if not self.device_path:
            try:
                piface = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, spath), PROPERTIES_IFACE)
                all_props = dict(piface.GetAll(DEVICE_IFACE))
                if self._matches_device(all_props):
                    self.device_path = spath
                    self.device_mac = str(all_props.get("Address") or "").upper()
                    self.device_name = str(all_props.get("Name") or all_props.get("Alias") or "")
            except Exception:
                return
        if spath != self.device_path:
            return

        if "Connected" in changed:
            now_conn = bool(changed["Connected"])
            if not now_conn and self.connected:
                self.connected = False
                self._detach_gatt("ble_disconnected")
                self._close_evdev()
                self.keys.reset()
                self._flush_state()
                log_info(f"Remote {self.device_mac} disconnected (sleep/out of range)")
            elif now_conn:
                self.connected = True
                self.attach_retry_count = 0
                self._try_attach_evdev()
                try:
                    piface = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, spath), PROPERTIES_IFACE)
                    if bool(piface.Get(DEVICE_IFACE, "ServicesResolved")):
                        self._attach_gatt()
                except Exception:
                    pass

        if "ServicesResolved" in changed and bool(changed["ServicesResolved"]) and self.connected and not self.attached:
            self._attach_gatt()

    def _on_interfaces_added(self, path: Any, interfaces: dict[str, Any]) -> None:
        if self.stopping or self.device_path or DEVICE_IFACE not in interfaces:
            return
        props = dict(interfaces[DEVICE_IFACE])
        if self._matches_device(props):
            self.device_path = str(path)
            self.device_mac = str(props.get("Address") or "").upper()
            self.device_name = str(props.get("Name") or props.get("Alias") or "")
            self.connected = bool(props.get("Connected", False))
            if self.connected and bool(props.get("ServicesResolved", False)):
                self._attach_gatt()

    # ── GATT HID fallback IO ────────────────────────────────────────────────

    def _on_hid_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            log_info("HID notify FD closed/errored")
            if self.connected and not self.stopping:
                self._schedule_attach_retry("hid_fd_hup")
            return False
        try:
            data = os.read(fd, 64)
        except OSError:
            return True
        if data:
            self.keys.process_gatt_hid_report(data)
        return True

    # ── Smart Toggle Voice State Machine ────────────────────────────────────

    def _voice_routing_targets(self) -> tuple[str, str]:
        rcfg = self.config_cache.get_remote_config()
        return str(rcfg.get("channelId") or "").strip(), str(rcfg.get("targetId") or "").strip()

    def _reset_voice_buffers(self) -> None:
        self.voice_decoder.reset(0, 0)
        self.voice_samples = array.array("h")
        self.voice_rx_frames = 0
        self.voice_rx_frame_bytes = 0
        self.voice_sync_count = 0
        self.voice_sync_exact = 0
        self.voice_sync_resyncs = 0
        self.voice_pending_syncs.clear()
        self.voice_auto_reopens = 0
        self.voice_mic_opened = False
        self.voice_open_retries = 0
        self.voice_stream_id = 0
        self.voice_last_rx_mono = 0.0
        self.voice_saw_speech = False
        self.voice_last_speech_mono = 0.0

    def _start_voice_session(self, trigger: str, enter_handsfree_immediately: bool = False) -> None:
        self._cancel_voice_timers()
        self._reset_voice_buffers()
        self._acquire_voice_ble_lock()
        self.voice_down_mono = time.monotonic()
        self.last_voice_at = now_ms()
        if enter_handsfree_immediately:
            self.voice_state = "hands_free"
            self.voice_mode_label = "hands_free"
            self.voice_handsfree_at_mono = self.voice_down_mono
            self._arm_handsfree_timers()
        else:
            self.voice_state = "pressed_starting"
            self.voice_mode_label = "ptt"
            self.voice_hold_timer_id = GLib.timeout_add(self.hold_threshold_ms, self._on_voice_hold_threshold)

        ch, tgt = self._voice_routing_targets()
        self.voice_ipc.notify_phase_async("listening", ch, tgt)
        self._flush_state()

        if not self.lecup_voice_applied:
            lecup_ok = self._set_ble_conn_profile("voice")
            open_delay_ms = 380 if lecup_ok else 100
        else:
            open_delay_ms = 100
        self.voice_open_timer_id = GLib.timeout_add(open_delay_ms, self._send_mic_open_cb)

    def _send_mic_open_cb(self) -> bool:
        self.voice_open_timer_id = None
        if self.voice_state not in ("pressed_starting", "ptt_holding", "hands_free"):
            return False
        if not self.attached or not self.tx_path:
            if self.voice_open_retries < 6:
                self.voice_open_retries += 1
                self.voice_open_timer_id = GLib.timeout_add(150, self._send_mic_open_cb)
            return False
        if not self.voice_mic_opened:
            self.voice_mic_opened = True
            self._write_tx([0x0C, 0x00])
        return False

    def _on_voice_key_down(self) -> None:
        if self.voice_state == "idle":
            self._start_voice_session(trigger="hid", enter_handsfree_immediately=False)
            return
        if self.voice_state == "pressed_starting":
            return
        if self.voice_state == "hands_free":
            if (time.monotonic() - self.voice_down_mono) < 0.35:
                return
            self._cancel_voice_timers()
            self.voice_state = "stopping_wait_release"
            self.voice_finish_timer_id = GLib.timeout_add(80, self._finish_voice_cb, True)
            return
        if self.voice_state == "ptt_holding" and (time.monotonic() - self.voice_down_mono) >= 0.45:
            log_info("Fresh voice press while in ptt_holding (missed release); resetting for new press")
            self._cancel_voice("missed_release_repress")
            self._start_voice_session(trigger="hid", enter_handsfree_immediately=False)
            return
        log_info(f"Voice key down ignored in state={self.voice_state}")

    def _on_voice_key_up(self) -> None:
        if self.voice_state == "pressed_starting":
            self._cancel_timer("voice_hold_timer_id")
            held_ms = int((time.monotonic() - self.voice_down_mono) * 1000)
            self.voice_state = "hands_free"
            self.voice_mode_label = "hands_free"
            self.voice_handsfree_at_mono = time.monotonic()
            self._arm_handsfree_timers()
            log_info(f"voice mode=hands_free heldMs={held_ms}")
            self._flush_state()
            return

        if self.voice_state == "ptt_holding":
            self._cancel_voice_timers()
            self.voice_state = "finishing"
            self.voice_finish_timer_id = GLib.timeout_add(70, self._finish_voice_cb, False)
            return

        if self.voice_state == "stopping_wait_release":
            if self.voice_finish_timer_id is None:
                self.voice_state = "idle"
                self._flush_state()
            return

    def _on_voice_hold_threshold(self) -> bool:
        self.voice_hold_timer_id = None
        if self.voice_state != "pressed_starting":
            return False
        if "voice" in self.keys.pressed_keys:
            self.voice_state = "ptt_holding"
            self.voice_mode_label = "ptt"
            self.voice_extend_timer_id = GLib.timeout_add(8000, self._on_mic_extend_tick)
            self.voice_max_timer_id = GLib.timeout_add(self.max_ptt_ms, self._on_voice_max_timeout)
            self._arm_voice_watchdog()
            log_info(f"voice mode=ptt heldMs={self.hold_threshold_ms}")
            self._flush_state()
        else:
            self.voice_state = "hands_free"
            self.voice_mode_label = "hands_free"
            self.voice_handsfree_at_mono = time.monotonic()
            self._arm_handsfree_timers()
            log_info("voice mode=hands_free heldMs=0")
            self._flush_state()
        return False

    def _arm_handsfree_timers(self) -> None:
        self._cancel_timer("voice_extend_timer_id")
        self._cancel_timer("voice_max_timer_id")
        self.voice_extend_timer_id = GLib.timeout_add(8000, self._on_mic_extend_tick)
        self.voice_max_timer_id = GLib.timeout_add(self.max_handsfree_ms, self._on_voice_max_timeout)
        self._arm_voice_watchdog()

    def _arm_voice_watchdog(self) -> None:
        self._cancel_timer("voice_watchdog_timer_id")
        self.voice_watchdog_timer_id = GLib.timeout_add(250, self._on_voice_watchdog_tick)

    def _on_voice_watchdog_tick(self) -> bool:
        if self.voice_state not in ("ptt_holding", "hands_free"):
            self.voice_watchdog_timer_id = None
            return False
        now_mono = time.monotonic()
        if self.voice_rx_frames > 0 and self.voice_last_rx_mono > 0.0:
            if (now_mono - self.voice_last_rx_mono) >= 1.5:
                log_info(f"Voice RX stalled for >=1.5s in state={self.voice_state}; auto-finishing")
                self.keys.pressed_keys.pop("voice", None)
                self._finish_voice_cb(False)
                return False
        if self.voice_state == "ptt_holding":
            elapsed = now_mono - self.voice_down_mono
            if elapsed >= 3.0 and self.voice_saw_speech and (now_mono - self.voice_last_speech_mono) >= 2.5:
                log_info("PTT post-speech silence (>=2.5s) detected (missed release guard); auto-finishing")
                self.keys.pressed_keys.pop("voice", None)
                self._finish_voice_cb(False)
                return False
            if elapsed >= 5.0 and not self.voice_saw_speech:
                log_info("PTT 5s silence timeout (missed release guard); cancelling")
                self.keys.pressed_keys.pop("voice", None)
                self._cancel_voice("ptt_silence_timeout")
                return False
        return True

    def _on_mic_extend_tick(self) -> bool:
        if self.voice_state not in ("hands_free", "ptt_holding"):
            self.voice_extend_timer_id = None
            return False
        self._acquire_voice_ble_lock()
        self._write_tx([0x0E, self.voice_stream_id & 0xFF])
        return True

    def _on_voice_max_timeout(self) -> bool:
        self.voice_max_timer_id = None
        if self.voice_state in ("hands_free", "ptt_holding", "pressed_starting"):
            log_info("Voice recording reached max safety duration; finishing")
            self._finish_voice_cb(False)
        return False

    def _finish_voice_cb(self, wait_release: bool) -> bool:
        self.voice_finish_timer_id = None
        self._cancel_voice_timers()
        self._write_tx([0x0D, self.voice_stream_id & 0xFF])
        self._release_voice_ble_lock()

        sample_count = len(self.voice_samples)
        duration_ms = int(sample_count * 1000 / max(1, self.sample_rate))
        mode = self.voice_mode_label
        frames = self.voice_rx_frames
        sync_count = self.voice_sync_count
        sync_exact = self.voice_sync_exact
        sync_resyncs = self.voice_sync_resyncs
        ch, tgt = self._voice_routing_targets()

        if sample_count > 0 and duration_ms >= 180:
            if sys.byteorder != "little":
                self.voice_samples.byteswap()
            pcm_bytes = self.voice_samples.tobytes()
            self.voice_ipc.submit_utterance_async(
                pcm_bytes=pcm_bytes,
                sample_rate=self.sample_rate,
                duration_ms=duration_ms,
                mode=mode,
                frames=frames,
                sync_count=sync_count,
                sync_exact=sync_exact,
                sync_resyncs=sync_resyncs,
                channel_id=ch,
                target_id=tgt,
            )
            log_info(
                f"Voice end mode={mode} dur={duration_ms}ms frames={frames} "
                f"sync={sync_count} (exact={sync_exact} resync={sync_resyncs})"
            )
        else:
            self.voice_ipc.notify_phase_async("idle", ch, tgt)
            log_info(f"Voice cancelled (too short/empty): dur={duration_ms}ms frames={frames}")

        self._reset_voice_buffers()
        if wait_release and "voice" in self.keys.pressed_keys:
            self.voice_state = "stopping_wait_release"
        else:
            self.voice_state = "idle"
        self._flush_state()
        return False

    def _cancel_voice(self, reason: str) -> None:
        self._cancel_voice_timers()
        self._write_tx([0x0D, self.voice_stream_id & 0xFF])
        self._release_voice_ble_lock()
        self._reset_voice_buffers()
        self.voice_state = "idle"
        ch, tgt = self._voice_routing_targets()
        self.voice_ipc.notify_phase_async("idle", ch, tgt)
        self._flush_state()
        log_info(f"Voice cancelled: {reason}")

    def _finalize_voice_on_disconnect(self, reason: str) -> None:
        self._cancel_voice_timers()
        self._release_voice_ble_lock()
        sample_count = len(self.voice_samples)
        duration_ms = int(sample_count * 1000 / max(1, self.sample_rate))
        ch, tgt = self._voice_routing_targets()
        if sample_count > 0 and duration_ms >= 300:
            if sys.byteorder != "little":
                self.voice_samples.byteswap()
            self.voice_ipc.submit_utterance_async(
                pcm_bytes=self.voice_samples.tobytes(),
                sample_rate=self.sample_rate,
                duration_ms=duration_ms,
                mode=self.voice_mode_label,
                frames=self.voice_rx_frames,
                sync_count=self.voice_sync_count,
                sync_exact=self.voice_sync_exact,
                sync_resyncs=self.voice_sync_resyncs,
                channel_id=ch,
                target_id=tgt,
            )
            log_info(f"Voice finalized on disconnect ({reason}) dur={duration_ms}ms frames={self.voice_rx_frames}")
        else:
            self.voice_ipc.notify_phase_async("idle", ch, tgt)
        self._reset_voice_buffers()
        self.voice_state = "idle"
        self._flush_state()

    # ── ATVV Control & Audio RX IO ──────────────────────────────────────────

    def _on_ctl_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            log_info("ATVV CTL FD closed/errored")
            if self.connected and not self.stopping:
                self._schedule_attach_retry("ctl_fd_hup")
            return False
        try:
            data = os.read(fd, 256)
        except OSError:
            return True
        if not data:
            return True

        op = data[0]
        if op == 0x0B and len(data) >= 7:
            ver_maj, ver_min = data[1], data[2]
            self.atvv_version = f"{ver_maj}.{ver_min}"
            codecs = data[3]
            if ver_maj >= 1:
                self.sample_rate = 16000 if (codecs & 0x02 or codecs == 0) else 8000
                self.bytes_per_frame = struct.unpack(">H", data[5:7])[0] or 240
            else:
                self.sample_rate = 16000 if (codecs & 0x02) else 8000
            self._flush_state()
            log_info(f"ATVV CAPS_RESP v{self.atvv_version} codecs=0x{codecs:02x} rate={self.sample_rate} frame={self.bytes_per_frame}")
            return True

        if op == 0x08:
            if self.voice_state == "idle":
                self._start_voice_session(trigger="ctl", enter_handsfree_immediately=False)
            elif self.voice_state == "hands_free" and (time.monotonic() - self.voice_down_mono) >= 0.45:
                self._cancel_voice_timers()
                self.voice_state = "stopping_wait_release"
                self.voice_finish_timer_id = GLib.timeout_add(80, self._finish_voice_cb, True)
            elif self.voice_state == "ptt_holding" and (time.monotonic() - self.voice_down_mono) >= 0.45:
                log_info("Received fresh START_SEARCH while in ptt_holding (missed release); resetting")
                self.keys.pressed_keys.pop("voice", None)
                self._cancel_voice("missed_release_repress")
                self._start_voice_session(trigger="ctl", enter_handsfree_immediately=False)
            elif not self.voice_mic_opened and self.voice_open_timer_id is None:
                self.voice_mic_opened = True
                self._write_tx([0x0C, 0x00])
            return True

        if op == 0x04:
            if len(data) >= 3:
                codec = data[2]
                if codec == 0x01:
                    self.sample_rate = 8000
                elif codec in (0x02, 0x03):
                    self.sample_rate = 16000
            stream_id = int(data[3]) if len(data) >= 4 else 0
            self.voice_stream_id = stream_id
            if self.voice_state == "idle":
                self._cancel_voice_timers()
                self._reset_voice_buffers()
                self.voice_stream_id = stream_id
                self.voice_mic_opened = True
                self.voice_down_mono = time.monotonic()
                self.last_voice_at = now_ms()
                self.voice_state = "ptt_holding"
                self.voice_mode_label = "ptt"
                self._acquire_voice_ble_lock()
                if not self.lecup_voice_applied:
                    self._set_ble_conn_profile("voice")
                self.voice_extend_timer_id = GLib.timeout_add(8000, self._on_mic_extend_tick)
                self.voice_max_timer_id = GLib.timeout_add(self.max_ptt_ms, self._on_voice_max_timeout)
                self._arm_voice_watchdog()
                ch, tgt = self._voice_routing_targets()
                self.voice_ipc.notify_phase_async("listening", ch, tgt)
                self._flush_state()
            log_info(f"ATVV AUDIO_START raw={data.hex()} rate={self.sample_rate} sid={stream_id} state={self.voice_state}")
            return True

        if op == 0x0A and len(data) >= 7:
            sync_frame = struct.unpack(">H", data[2:4])[0]
            sync_pred = struct.unpack(">h", data[4:6])[0]
            sync_idx = max(0, min(88, data[6]))
            self.voice_sync_count += 1
            if sync_frame == self.voice_rx_frames:
                if self.voice_decoder.pred == sync_pred and self.voice_decoder.step_index == sync_idx:
                    self.voice_sync_exact += 1
                else:
                    self.voice_sync_resyncs += 1
                    self.voice_decoder.reset(sync_pred, sync_idx)
            elif sync_frame > self.voice_rx_frames:
                if sync_frame - self.voice_rx_frames <= 2:
                    self.voice_pending_syncs[sync_frame] = (sync_pred, sync_idx)
                else:
                    self.voice_sync_resyncs += 1
                    self.voice_rx_frames = sync_frame
                    self.voice_decoder.reset(sync_pred, sync_idx)
            return True

        if op == 0x00:
            log_info(f"ATVV AUDIO_STOP raw={data.hex()} state={self.voice_state}")
            if self.voice_state == "hands_free":
                since_hf = time.monotonic() - self.voice_handsfree_at_mono
                if since_hf < 0.8 and self.voice_auto_reopens < 1:
                    self.voice_auto_reopens += 1
                    self.voice_decoder.reset(0, 0)
                    self.voice_rx_frames = 0
                    self.voice_rx_frame_bytes = 0
                    self.voice_pending_syncs.clear()
                    self._cancel_timer("voice_reopen_timer_id")
                    self.voice_reopen_timer_id = GLib.timeout_add(150, self._reopen_handsfree_mic_cb)
                else:
                    self._finish_voice_cb(False)
            elif self.voice_state in ("ptt_holding", "pressed_starting"):
                self._finish_voice_cb(False)
            return True

        log_info(f"ATVV CTL other: {data.hex()}")
        return True

    def _reopen_handsfree_mic_cb(self) -> bool:
        self.voice_reopen_timer_id = None
        if self.voice_state == "hands_free" and self.connected:
            self._write_tx([0x0C, 0x00])
        return False

    def _on_rx_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            log_info("ATVV RX FD closed/errored")
            if self.connected and not self.stopping:
                self._schedule_attach_retry("rx_fd_hup")
            return False
        try:
            data = os.read(fd, 1024)
        except OSError:
            return True
        if not data or self.voice_state == "idle":
            return True

        self.voice_last_rx_mono = time.monotonic()

        if len(data) == 134 and self.atvv_version.startswith("0."):
            pred = struct.unpack(">h", data[3:5])[0]
            step_idx = max(0, min(88, data[5]))
            self.voice_decoder.reset(pred, step_idx)
            self.voice_samples.extend(self.voice_decoder.decode_bytes(data[6:]))
            self.voice_rx_frames += 1
            return True

        if self.voice_rx_frame_bytes == 0:
            pending = self.voice_pending_syncs.pop(self.voice_rx_frames, None)
            if pending is not None:
                spred, sidx = pending
                if self.voice_decoder.pred == spred and self.voice_decoder.step_index == sidx:
                    self.voice_sync_exact += 1
                else:
                    self.voice_sync_resyncs += 1
                    self.voice_decoder.reset(spred, sidx)

        decoded = self.voice_decoder.decode_bytes(data)
        self.voice_samples.extend(decoded)
        if decoded:
            mean_abs = sum(abs(s) for s in decoded) / len(decoded)
            if mean_abs >= 260.0:
                self.voice_saw_speech = True
                self.voice_last_speech_mono = self.voice_last_rx_mono
        frame_len = max(20, int(self.bytes_per_frame or 240))
        self.voice_rx_frame_bytes += len(data)
        while self.voice_rx_frame_bytes >= frame_len:
            self.voice_rx_frame_bytes -= frame_len
            self.voice_rx_frames += 1
        return True

    # ── Lifecycle ───────────────────────────────────────────────────────────

    def stop(self) -> bool:
        if self.stopping:
            return False
        self.stopping = True
        restore_path = self.adapter_power_restore_path
        self._cancel_timer("adapter_power_timer_id")
        if restore_path:
            self._power_on_adapter_cb(restore_path)
        self._cancel_voice_timers()
        if self.voice_state != "idle":
            self._write_tx([0x0D, self.voice_stream_id & 0xFF])
        self._release_voice_ble_lock()
        self._detach_gatt("shutdown")
        self._close_evdev()
        if self.inotify_watch_id is not None:
            self._glib_remove_source(self.inotify_watch_id)
            self.inotify_watch_id = None
        if self.inotify_fd is not None:
            try:
                os.close(self.inotify_fd)
            except OSError:
                pass
            self.inotify_fd = None
        for rec in self.receivers:
            try:
                rec.remove()
            except Exception:
                pass
        self.receivers.clear()
        self.tv_client.close()
        self._flush_state()
        self._release_daemon_lock()
        self.loop.quit()
        return False

    def run(self) -> int:
        if not self._acquire_daemon_lock():
            log_info(f"Another friday-tv-remote daemon already holds {self.lock_path}; exiting")
            return 1

        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                if GLibUnix is not None and hasattr(GLibUnix, "signal_add"):
                    GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, sig, self.stop)
                else:
                    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, self.stop)
            except Exception:
                signal.signal(sig, lambda *_a: GLib.idle_add(self.stop))

        self._setup_inotify()

        self.receivers.append(
            self.bus.add_signal_receiver(
                self._on_properties_changed,
                dbus_interface=PROPERTIES_IFACE,
                signal_name="PropertiesChanged",
                bus_name=BLUEZ_SERVICE,
                path_keyword="path",
            )
        )
        self.receivers.append(
            self.bus.add_signal_receiver(
                self._on_interfaces_added,
                dbus_interface=OBJECT_MANAGER_IFACE,
                signal_name="InterfacesAdded",
                bus_name=BLUEZ_SERVICE,
            )
        )
        self.receivers.append(
            self.bus.add_signal_receiver(
                self._on_device_disconnected_signal,
                dbus_interface=DEVICE_IFACE,
                signal_name="Disconnected",
                bus_name=BLUEZ_SERVICE,
                path_keyword="path",
            )
        )

        path, props = self._locate_device()
        if path and props:
            self.device_path = path
            self.device_mac = str(props.get("Address") or "").upper()
            self.device_name = str(props.get("Name") or props.get("Alias") or "")
            self.connected = bool(props.get("Connected", False))
            if self.connected and bool(props.get("ServicesResolved", False)):
                self._attach_gatt()
        else:
            log_info("No paired Chromecast Remote found yet; waiting for BlueZ device...")

        self._flush_state()
        log_info(
            f"Ready (pid={os.getpid()}, home={self.friday_home}, mac={self.device_mac or 'auto'}, "
            f"input={self._input_source_label()}, okLongPressMs={self.keys.ok_long_press_ms})"
        )

        try:
            self.loop.run()
        finally:
            self._release_voice_ble_lock()
            self._detach_gatt("exit")
            self._close_evdev()
            self.tv_client.close()
            self._release_daemon_lock()
        return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Standalone Google G9N9N TV Remote Daemon for Friday")
    p.add_argument("--home", default="", help="Friday data home (default: ~/.friday or ~/.super-agent)")
    p.add_argument("--mac", default="", help="Optional remote MAC address (auto-detects paired G9N9N if omitted)")
    p.add_argument("--lecup-bin", default="/usr/local/bin/friday-ble-lecup")
    p.add_argument("--hold-threshold-ms", type=int, default=700)
    p.add_argument("--max-handsfree-ms", type=int, default=60_000)
    p.add_argument("--max-ptt-ms", type=int, default=20_000)
    p.add_argument("--repeat-delay-ms", type=int, default=380)
    p.add_argument("--repeat-interval-ms", type=int, default=115)
    p.add_argument("--ok-long-press-ms", type=int, default=450)
    return p


def main() -> int:
    if dbus is None or GLib is None:
        sys.stderr.write("ERROR: python3-dbus and PyGObject (GLib) are required to run the live daemon.\n")
        return 2
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    args = build_parser().parse_args()
    daemon = StandaloneTvRemoteDaemon(args)
    return daemon.run()


if __name__ == "__main__":
    sys.exit(main())
