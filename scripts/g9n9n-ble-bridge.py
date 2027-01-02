#!/usr/bin/env python3
"""BlueZ D-Bus bridge for Google Chromecast Voice Remote (G9N9N).

Streams button events (via HID Input Report GATT 0x2a4d AcquireNotify, requiring
no root or /dev/input permissions) and 16 kHz mono PCM voice utterances (via
Google ATVV v1.0 / v0.4 IMA-ADPCM over AB5E0001..0004) as JSONL on stdout.

Voice button supports smart toggle:
  - Short press (< --hold-threshold-ms, default 700ms): hands-free recording;
    press Voice again to finish and send, or Back to cancel. Sends MIC_EXTEND
    periodically to bypass the 60s hardware timeout.
  - Long press (>= --hold-threshold-ms): push-to-talk; release to finish and send.

Coexists with Laifen / Health-Scale BLE watchers on Intel 3165 adapters by
acquiring --voice-lock-file and sending SIGUSR1 to laifen only while voice
recording is active.
"""

from __future__ import annotations

import argparse
import array
import base64
import json
import os
import signal
import struct
import subprocess
import sys
import time
from typing import Any

import dbus
import dbus.mainloop.glib
from gi.repository import GLib
try:
    from gi.repository import GLibUnix  # type: ignore[attr-defined]
except Exception:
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
    0x11: "input",       # Consumer 0x0089 (Media Select TV / Input Source)
}

REPEAT_KEYS = frozenset({"up", "down", "left", "right", "vol_up", "vol_down"})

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


def emit(event: dict[str, Any]) -> None:
    event.setdefault("ts", now_ms())
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log_err(msg: str) -> None:
    sys.stderr.write(f"[g9n9n-ble] {msg}\n")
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


class G9N9NBridge:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.target_mac = (args.mac or "").strip().upper()
        self.voice_lock_file = (args.voice_lock_file or "").strip()
        self.laifen_state_file = (args.laifen_state_file or "").strip()
        self.state_file = (args.state_file or "").strip()
        self.lecup_bin = (args.lecup_bin or "").strip()
        self.hold_threshold_ms = max(250, int(args.hold_threshold_ms))
        self.max_handsfree_ms = max(10_000, int(args.max_handsfree_ms))
        self.max_ptt_ms = max(5_000, int(args.max_ptt_ms))
        self.repeat_delay_ms = max(150, int(args.repeat_delay_ms))
        self.repeat_interval_ms = max(60, int(args.repeat_interval_ms))
        self.ok_long_press_ms = max(350, int(args.ok_long_press_ms))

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

        self.tx_path: str | None = None
        self.rx_path: str | None = None
        self.ctl_path: str | None = None
        self.hid_path: str | None = None
        self.batt_path: str | None = None

        self.rx_fd: int | None = None
        self.ctl_fd: int | None = None
        self.hid_fd: int | None = None
        self.io_watches: list[int] = []
        self.receivers: list[Any] = []
        self.attach_retry_timer_id: int | None = None
        self.attach_retry_count = 0
        self.attached = False
        self.last_zombie_disconnect_mono = 0.0
        self.consecutive_zombie_flushes = 0
        self.last_adapter_reset_mono = 0.0
        self.lecup_voice_applied = False
        self.adapter_power_timer_id: int | None = None
        self.adapter_power_restore_path: str | None = None

        # HID button state
        self.pressed_codes: set[int] = set()
        self.repeat_timers: dict[str, int] = {}
        self.ok_long_timer_id: int | None = None
        self.ok_long_fired = False

        # Voice state machine:
        # idle | pressed_starting | ptt_holding | hands_free | stopping_wait_release | finishing
        self.voice_state = "idle"
        self.voice_down_mono = 0.0
        self.voice_handsfree_at_mono = 0.0
        self.voice_auto_reopens = 0
        self.voice_mic_opened = False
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
        self.voice_v04_mode = False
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

        self.last_key_at: int | None = None
        self.last_voice_at: int | None = None

    def _cancel_timer(self, attr: str) -> None:
        tid = getattr(self, attr, None)
        if tid is not None:
            try:
                GLib.source_remove(tid)
            except Exception:
                pass
            setattr(self, attr, None)

    def _cancel_all_repeat_timers(self) -> None:
        for tid in list(self.repeat_timers.values()):
            try:
                GLib.source_remove(tid)
            except Exception:
                pass
        self.repeat_timers.clear()
        self._cancel_timer("ok_long_timer_id")
        self.ok_long_fired = False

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
                log_err(f"BLE LE connection profile -> {mode} ({self.device_mac})")
                return True
            detail = (proc.stderr or proc.stdout or "").strip()
            log_err(f"BLE LE connection profile {mode} skipped (rc={proc.returncode}): {detail}")
            return False
        except Exception as exc:
            log_err(f"BLE LE connection profile {mode} error: {exc}")
            return False

    def _flush_state(self) -> None:
        if not self.state_file:
            return
        atomic_write_json(
            self.state_file,
            {
                "pid": os.getpid(),
                "mac": self.device_mac,
                "name": self.device_name,
                "connected": self.connected,
                "attached": self.attached,
                "battery": self.battery_level,
                "atvvVersion": self.atvv_version,
                "sampleRate": self.sample_rate,
                "voiceState": self.voice_state,
                "lastKeyAt": self.last_key_at,
                "lastVoiceAt": self.last_voice_at,
                "updatedAt": now_ms(),
            },
        )

    # ── BLE yield coordination with Laifen watcher ──────────────────────────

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
        if not self.voice_lock_file:
            return
        try:
            parent = os.path.dirname(os.path.abspath(self.voice_lock_file))
            os.makedirs(parent, mode=0o700, exist_ok=True)
            with open(self.voice_lock_file, "w", encoding="utf-8") as fh:
                fh.write(f"g9n9n-voice pid={os.getpid()} ts={now_ms()}\n")
        except Exception:
            pass
        self._signal_laifen_watcher()

    def _release_voice_ble_lock(self) -> None:
        if not self.voice_lock_file:
            return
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
        self._cancel_all_repeat_timers()
        self.pressed_codes.clear()
        self.lecup_voice_applied = False
        for wid in self.io_watches:
            try:
                GLib.source_remove(wid)
            except Exception:
                pass
        self.io_watches.clear()
        for attr in ("rx_fd", "ctl_fd", "hid_fd"):
            fd = getattr(self, attr, None)
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
                setattr(self, attr, None)
        self.tx_path = None
        self.rx_path = None
        self.ctl_path = None
        self.hid_path = None
        self.batt_path = None
        self.attached = False
        if self.voice_state != "idle":
            self._finalize_voice_on_disconnect(reason or "disconnected")

    def _schedule_attach_retry(self, err_msg: str) -> None:
        self._detach_gatt()
        self.attach_retry_count += 1
        # If BlueZ reports Connected=True while ATT says "Not connected" / "NoReply", the
        # link is a stale half-open zombie (common on Intel 3165 after link-layer stalls).
        # Flushing with Disconnect() resets BlueZ; if 2+ consecutive zombie loops occur,
        # power-cycling the HCI adapter clears the wedged Intel 3165 controller state.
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
                        log_err(
                            f"Repeated stale ATT zombie loop on {adapter_path}; "
                            "power-cycling adapter for 1s to reset wedged HCI state"
                        )
                        try:
                            aprops = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, adapter_path), PROPERTIES_IFACE)
                            aprops.Set(ADAPTER_IFACE, "Powered", dbus.Boolean(False, variant_level=1))
                            self._cancel_timer("adapter_power_timer_id")
                            self.adapter_power_restore_path = adapter_path
                            self.adapter_power_timer_id = GLib.timeout_add(
                                1000, self._power_on_adapter_cb, adapter_path
                            )
                        except Exception as exc:
                            log_err(f"Adapter power-off failed: {exc}")
                        self.connected = False
                        self.attach_retry_count = 0
                        self._flush_state()
                        emit({"type": "connection", "connected": False, "mac": self.device_mac, "reason": "hci_reset"})
                        return

                log_err(
                    f"Detected stale BlueZ Connected=True with dead ATT bearer "
                    f"(streak={self.consecutive_zombie_flushes}); flushing via Disconnect()"
                )
                try:
                    dev = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.device_path), DEVICE_IFACE)
                    dev.Disconnect(timeout=3)
                except Exception as exc:
                    log_err(f"Zombie Disconnect() note: {exc}")
                self.connected = False
                self.attach_retry_count = 0
                self._flush_state()
                emit({"type": "connection", "connected": False, "mac": self.device_mac, "reason": "stale_att_flushed"})
                return

        delays = (250, 600, 1500, 3000, 5000, 10000)
        delay_ms = delays[min(self.attach_retry_count - 1, len(delays) - 1)]
        if self.attach_retry_count <= 4 or self.attach_retry_count % 6 == 0:
            log_err(f"GATT attach retry #{self.attach_retry_count} in {delay_ms}ms ({err_msg})")
        self._cancel_timer("attach_retry_timer_id")
        self.attach_retry_timer_id = GLib.timeout_add(delay_ms, self._retry_attach_cb)

    def _power_on_adapter_cb(self, adapter_path: str) -> bool:
        self.adapter_power_timer_id = None
        self.adapter_power_restore_path = None
        try:
            aprops = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, adapter_path), PROPERTIES_IFACE)
            aprops.Set(ADAPTER_IFACE, "Powered", dbus.Boolean(True, variant_level=1))
            log_err(f"Powered {adapter_path} back on after zombie HCI reset")
        except Exception as exc:
            log_err(f"Adapter power-on failed: {exc}")
        return False

    def _retry_attach_cb(self) -> bool:
        self.attach_retry_timer_id = None
        if not self.stopping and self.connected:
            self._attach_gatt()
        return False

    def _attach_gatt(self) -> None:
        if self.stopping or not self.device_path or not self.connected:
            return
        self._detach_gatt()
        try:
            objs = self._get_managed_objects()
        except Exception as exc:
            self._schedule_attach_retry(str(exc))
            return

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

        if not self.hid_path or not self.tx_path or not self.rx_path or not self.ctl_path:
            self._schedule_attach_retry(
                f"missing GATT chars hid={bool(self.hid_path)} tx={bool(self.tx_path)} rx={bool(self.rx_path)} ctl={bool(self.ctl_path)}"
            )
            return

        # Read battery level (best effort)
        if self.batt_path:
            try:
                bchar = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.batt_path), GATT_CHAR_IFACE)
                raw = bytes(int(b) & 0xFF for b in bchar.ReadValue(dbus.Dictionary({}, signature="sv"), timeout=3))
                if raw:
                    self.battery_level = int(raw[0])
            except Exception:
                pass

        try:
            hid_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.hid_path), GATT_CHAR_IFACE)
            ctl_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.ctl_path), GATT_CHAR_IFACE)
            rx_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.rx_path), GATT_CHAR_IFACE)

            # BlueZ HoGP intercepts StartNotify PropertiesChanged for HID 0x2a4d, so
            # AcquireNotify is required for 0x2a4d as well as high-rate ATVV CTL/RX.
            self.hid_fd = hid_char.AcquireNotify(dbus.Dictionary({}, signature="sv"), timeout=5)[0].take()
            self.ctl_fd = ctl_char.AcquireNotify(dbus.Dictionary({}, signature="sv"), timeout=5)[0].take()
            self.rx_fd = rx_char.AcquireNotify(dbus.Dictionary({}, signature="sv"), timeout=5)[0].take()
        except Exception as exc:
            self._schedule_attach_retry(str(exc))
            return

        self.io_watches.append(GLib.io_add_watch(self.hid_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_hid_io))
        self.io_watches.append(GLib.io_add_watch(self.ctl_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_ctl_io))
        self.io_watches.append(GLib.io_add_watch(self.rx_fd, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_rx_io))
        self.attached = True
        self.attach_retry_count = 0
        self.consecutive_zombie_flushes = 0

        # Query ATVV capabilities (v1.0, 8k+16k ADPCM, On-request model=0x00 so the remote
        # sends START_SEARCH and waits for MIC_OPEN after laifen yields & 7.5ms settles).
        self._write_tx([0x0A, 0x01, 0x00, 0x00, 0x03, 0x00])
        # Keep the active awake session on G9N9N's native 7.5ms/latency=0 PPCP; the remote
        # saves battery by disconnecting on its own after ~30-60s of inactivity.
        self._set_ble_conn_profile("voice")
        self._flush_state()
        emit(
            {
                "type": "connection",
                "connected": True,
                "mac": self.device_mac,
                "name": self.device_name,
                "battery": self.battery_level,
            }
        )
        log_err(f"Attached to {self.device_mac} ({self.device_name}) battery={self.battery_level}%")

    def _write_tx(self, payload: list[int]) -> bool:
        if not self.tx_path or not self.connected:
            return False
        try:
            tx_char = dbus.Interface(self.bus.get_object(BLUEZ_SERVICE, self.tx_path), GATT_CHAR_IFACE)
            arr = dbus.Array([dbus.Byte(b & 0xFF) for b in payload], signature="y")
            tx_char.WriteValue(arr, dbus.Dictionary({"type": dbus.String("command")}, signature="sv"), timeout=3)
            return True
        except Exception as exc:
            log_err(f"ATVV TX write {bytes(payload).hex()} failed: {exc}")
            return False

    # ── BlueZ D-Bus signal handlers ─────────────────────────────────────────

    def _on_device_disconnected_signal(
        self,
        reason: Any,
        message: Any,
        path: str | None = None,
    ) -> None:
        if self.stopping or not path or (self.device_path and str(path) != self.device_path):
            return
        log_err(f"BlueZ Disconnected signal: reason={reason} message={message}")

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
                self._flush_state()
                emit({"type": "connection", "connected": False, "mac": self.device_mac, "reason": "ble_disconnected"})
                log_err(f"Remote {self.device_mac} disconnected (sleep/out of range)")
            elif now_conn:
                self.connected = True
                self.attach_retry_count = 0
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

    # ── HID Input Report IO (00002a4d via AcquireNotify) ────────────────────

    def _on_hid_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            log_err("HID notify FD closed/errored")
            if self.connected and not self.stopping:
                self._schedule_attach_retry("hid_fd_hup")
            return False
        try:
            data = os.read(fd, 64)
        except OSError:
            return True
        self._process_hid_report(data)
        return True

    def _process_hid_report(self, data: bytes) -> None:
        if not data:
            return
        new_codes = {b for b in data if b != 0}
        # Detect a missed HID release [0x00] when a fresh Voice press [0x09] arrives while
        # 0x09 is still recorded as held from a previous session.
        if (
            0x09 in new_codes
            and 0x09 in self.pressed_codes
            and self.voice_state in ("ptt_holding", "hands_free")
            and (time.monotonic() - self.voice_down_mono) >= 0.45
        ):
            self.pressed_codes.discard(0x09)
            if self.voice_state == "ptt_holding":
                log_err("Detected fresh HID 0x09 while stuck in ptt_holding (missed release); resetting and starting new session")
                self._cancel_voice("missed_release_repress")
            else:
                self._on_voice_key_down()
                self.pressed_codes = new_codes
                return
        down_codes = new_codes - self.pressed_codes
        up_codes = self.pressed_codes - new_codes
        self.pressed_codes = new_codes

        for code in sorted(down_codes):
            self._handle_key_down(code)
        for code in sorted(up_codes):
            self._handle_key_up(code)

    def _handle_key_down(self, code: int) -> None:
        key = HID_CODE_MAP.get(code)
        if not key:
            log_err(f"Unknown HID code down: 0x{code:02x}")
            return
        self.last_key_at = now_ms()

        if key == "voice":
            self._on_voice_key_down()
            return

        # Back button during any active voice recording acts as quick cancel
        if key == "back" and self.voice_state in ("hands_free", "pressed_starting", "ptt_holding"):
            self.pressed_codes.discard(0x09)
            self._cancel_voice("back_key")
            return

        if key == "ok":
            self._cancel_timer("ok_long_timer_id")
            self.ok_long_fired = False
            self.ok_long_timer_id = GLib.timeout_add(self.ok_long_press_ms, self._on_ok_long_timeout, code)
            return

        emit({"type": "key", "key": key, "action": "press", "code": code})
        if key in REPEAT_KEYS:
            self._stop_repeat(key)
            self.repeat_timers[key] = GLib.timeout_add(self.repeat_delay_ms, self._on_repeat_delay, key, code)

    def _handle_key_up(self, code: int) -> None:
        key = HID_CODE_MAP.get(code)
        if not key:
            return

        if key == "voice":
            self._on_voice_key_up()
            return

        if key == "ok":
            was_long = self.ok_long_fired
            self._cancel_timer("ok_long_timer_id")
            self.ok_long_fired = False
            if not was_long:
                emit({"type": "key", "key": "ok", "action": "press", "code": code})
            return

        if key in REPEAT_KEYS:
            self._stop_repeat(key)

    def _on_ok_long_timeout(self, code: int) -> bool:
        self.ok_long_timer_id = None
        if 0x07 in self.pressed_codes:
            self.ok_long_fired = True
            emit({"type": "key", "key": "ok", "action": "long_press", "code": code})
        return False

    def _stop_repeat(self, key: str) -> None:
        tid = self.repeat_timers.pop(key, None)
        if tid is not None:
            try:
                GLib.source_remove(tid)
            except Exception:
                pass

    def _on_repeat_delay(self, key: str, code: int) -> bool:
        self.repeat_timers.pop(key, None)
        if code not in self.pressed_codes:
            return False
        emit({"type": "key", "key": key, "action": "repeat", "code": code})
        self.repeat_timers[key] = GLib.timeout_add(self.repeat_interval_ms, self._on_repeat_tick, key, code)
        return False

    def _on_repeat_tick(self, key: str, code: int) -> bool:
        if code not in self.pressed_codes:
            self.repeat_timers.pop(key, None)
            return False
        emit({"type": "key", "key": key, "action": "repeat", "code": code})
        return True

    # ── Smart Toggle Voice State Machine ────────────────────────────────────

    def _reset_voice_buffers(self) -> None:
        self.voice_decoder.reset(0, 0)
        self.voice_samples = array.array("h")
        self.voice_rx_frames = 0
        self.voice_rx_frame_bytes = 0
        self.voice_sync_count = 0
        self.voice_sync_exact = 0
        self.voice_sync_resyncs = 0
        self.voice_pending_syncs.clear()
        self.voice_v04_mode = False
        self.voice_auto_reopens = 0
        self.voice_mic_opened = False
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

        emit({"type": "voice_start", "mode": "hands_free" if enter_handsfree_immediately else "pending", "trigger": trigger})
        self._flush_state()
        # Only run HCI_LE_Connection_Update if not already applied on this BLE connection,
        # avoiding redundant mid-keypress LL_CONNECTION_UPDATE_IND that can drop HID release.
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
        if not self.voice_mic_opened:
            self.voice_mic_opened = True
            self._write_tx([0x0C, 0x00])
        return False

    def _on_voice_key_down(self) -> None:
        if self.voice_state == "idle":
            self._start_voice_session(trigger="hid", enter_handsfree_immediately=False)
            return

        if self.voice_state == "pressed_starting":
            # CTL 0x08 START_SEARCH may arrive a few ms before HID 0x09 down for the same press
            return

        if self.voice_state == "hands_free":
            if (time.monotonic() - self.voice_down_mono) < 0.35:
                return
            # Second press stops hands-free recording and sends utterance
            self._cancel_voice_timers()
            self.voice_state = "stopping_wait_release"
            self.voice_finish_timer_id = GLib.timeout_add(80, self._finish_voice_cb, True)
            return

        # Ignore duplicate presses while already finishing
        log_err(f"Voice key down ignored in state={self.voice_state}")

    def _on_voice_key_up(self) -> None:
        if self.voice_state == "pressed_starting":
            # Short press (< hold_threshold_ms): switch to hands-free continuous mode!
            self._cancel_timer("voice_hold_timer_id")
            held_ms = int((time.monotonic() - self.voice_down_mono) * 1000)
            self.voice_state = "hands_free"
            self.voice_mode_label = "hands_free"
            self.voice_handsfree_at_mono = time.monotonic()
            self._arm_handsfree_timers()
            emit({"type": "voice_mode", "mode": "hands_free", "heldMs": held_ms})
            self._flush_state()
            return

        if self.voice_state == "ptt_holding":
            # Long press released: push-to-talk stop with 70ms BLE tail drain (7.5ms interval)
            self._cancel_voice_timers()
            self.voice_state = "finishing"
            self.voice_finish_timer_id = GLib.timeout_add(70, self._finish_voice_cb, False)
            return

        if self.voice_state == "stopping_wait_release":
            # Release after the second tap that stopped hands-free
            if self.voice_finish_timer_id is None:
                self.voice_state = "idle"
                self._flush_state()
            return

    def _on_voice_hold_threshold(self) -> bool:
        self.voice_hold_timer_id = None
        if self.voice_state != "pressed_starting":
            return False
        if 0x09 in self.pressed_codes:
            self.voice_state = "ptt_holding"
            self.voice_mode_label = "ptt"
            # Cap PTT at max_ptt_ms (20s) + silence/stall watchdog so a missed HID release can never wedge voice
            self.voice_extend_timer_id = GLib.timeout_add(8000, self._on_mic_extend_tick)
            self.voice_max_timer_id = GLib.timeout_add(self.max_ptt_ms, self._on_voice_max_timeout)
            self._arm_voice_watchdog()
            emit({"type": "voice_mode", "mode": "ptt", "heldMs": self.hold_threshold_ms})
            self._flush_state()
        else:
            # Triggered via CTL 0x08 without HID hold -> stay in hands-free mode
            self.voice_state = "hands_free"
            self.voice_mode_label = "hands_free"
            self.voice_handsfree_at_mono = time.monotonic()
            self._arm_handsfree_timers()
            emit({"type": "voice_mode", "mode": "hands_free", "heldMs": 0})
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
        # 1) RX frame stall watchdog (if remote stopped streaming silently)
        if self.voice_rx_frames > 0 and self.voice_last_rx_mono > 0.0:
            if (now_mono - self.voice_last_rx_mono) >= 1.5:
                log_err(f"Voice RX stalled for >=1.5s in state={self.voice_state}; auto-finishing")
                self.pressed_codes.discard(0x09)
                self._finish_voice_cb(False)
                return False
        # 2) Missed HID release guard in ptt_holding: auto-finish after post-speech silence
        if self.voice_state == "ptt_holding":
            elapsed = now_mono - self.voice_down_mono
            if elapsed >= 3.0 and self.voice_saw_speech and (now_mono - self.voice_last_speech_mono) >= 2.5:
                log_err("PTT post-speech silence (>=2.5s) detected (missed release guard); auto-finishing")
                self.pressed_codes.discard(0x09)
                self._finish_voice_cb(False)
                return False
            if elapsed >= 5.0 and not self.voice_saw_speech:
                log_err("PTT 5s silence timeout (missed release guard); cancelling")
                self.pressed_codes.discard(0x09)
                self._cancel_voice("ptt_silence_timeout")
                return False
        return True

    def _on_mic_extend_tick(self) -> bool:
        if self.voice_state not in ("hands_free", "ptt_holding"):
            self.voice_extend_timer_id = None
            return False
        self._acquire_voice_ble_lock()  # refresh mtime
        self._write_tx([0x0E, self.voice_stream_id & 0xFF])
        return True

    def _on_voice_max_timeout(self) -> bool:
        self.voice_max_timer_id = None
        if self.voice_state in ("hands_free", "ptt_holding", "pressed_starting"):
            log_err("Voice recording reached max safety duration; finishing")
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

        if sample_count > 0 and duration_ms >= 180:
            if sys.byteorder != "little":
                self.voice_samples.byteswap()
            pcm_b64 = base64.b64encode(self.voice_samples.tobytes()).decode("ascii")
            emit(
                {
                    "type": "voice_end",
                    "mode": mode,
                    "sampleRate": self.sample_rate,
                    "channels": 1,
                    "durationMs": duration_ms,
                    "frames": frames,
                    "syncCount": sync_count,
                    "syncExact": sync_exact,
                    "syncResyncs": sync_resyncs,
                    "pcmBase64": pcm_b64,
                }
            )
            log_err(
                f"Voice end mode={mode} dur={duration_ms}ms frames={frames} "
                f"sync={sync_count} (exact={sync_exact} resync={sync_resyncs})"
            )
        else:
            emit({"type": "voice_cancel", "reason": "empty_or_too_short", "durationMs": duration_ms, "frames": frames})
            log_err(f"Voice cancelled (too short/empty): dur={duration_ms}ms frames={frames}")

        self._reset_voice_buffers()
        if wait_release and 0x09 in self.pressed_codes:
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
        emit({"type": "voice_cancel", "reason": reason})
        self._flush_state()
        log_err(f"Voice cancelled: {reason}")

    def _finalize_voice_on_disconnect(self, reason: str) -> None:
        self._cancel_voice_timers()
        self._release_voice_ble_lock()
        sample_count = len(self.voice_samples)
        duration_ms = int(sample_count * 1000 / max(1, self.sample_rate))
        if sample_count > 0 and duration_ms >= 300:
            if sys.byteorder != "little":
                self.voice_samples.byteswap()
            pcm_b64 = base64.b64encode(self.voice_samples.tobytes()).decode("ascii")
            log_err(
                f"Voice finalized on disconnect ({reason}) mode={self.voice_mode_label} dur={duration_ms}ms "
                f"frames={self.voice_rx_frames} sync={self.voice_sync_count} "
                f"(exact={self.voice_sync_exact} resync={self.voice_sync_resyncs})"
            )
            emit(
                {
                    "type": "voice_end",
                    "mode": self.voice_mode_label,
                    "sampleRate": self.sample_rate,
                    "channels": 1,
                    "durationMs": duration_ms,
                    "frames": self.voice_rx_frames,
                    "syncCount": self.voice_sync_count,
                    "syncExact": self.voice_sync_exact,
                    "syncResyncs": self.voice_sync_resyncs,
                    "pcmBase64": pcm_b64,
                }
            )
        else:
            emit({"type": "voice_cancel", "reason": reason})
        self._reset_voice_buffers()
        self.voice_state = "idle"
        self._flush_state()

    # ── ATVV Control & Audio RX IO ──────────────────────────────────────────

    def _on_ctl_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            log_err("ATVV CTL FD closed/errored")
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
            # CAPS_RESP: [0x0B, ver_hi, ver_lo, codecs, assistant_model, frame_hi, frame_lo, ...]
            ver_maj, ver_min = data[1], data[2]
            self.atvv_version = f"{ver_maj}.{ver_min}"
            codecs = data[3]
            if ver_maj >= 1:
                self.sample_rate = 16000 if (codecs & 0x02 or codecs == 0) else 8000
                self.bytes_per_frame = struct.unpack(">H", data[5:7])[0] or 240
            else:
                self.sample_rate = 16000 if (codecs & 0x02) else 8000
            self._flush_state()
            log_err(f"ATVV CAPS_RESP v{self.atvv_version} codecs=0x{codecs:02x} rate={self.sample_rate} frame={self.bytes_per_frame}")
            return True

        if op == 0x08:
            # START_SEARCH sent by remote on assistant button press.
            # Do NOT bypass voice_open_timer_id here so laifen finishes stopping BLE scan first.
            if self.voice_state == "idle":
                self._start_voice_session(trigger="ctl", enter_handsfree_immediately=False)
            elif self.voice_state == "hands_free" and (time.monotonic() - self.voice_down_mono) >= 0.45:
                # Second press in hands-free mode finishes and sends
                self._cancel_voice_timers()
                self.voice_state = "stopping_wait_release"
                self.voice_finish_timer_id = GLib.timeout_add(80, self._finish_voice_cb, True)
            elif self.voice_state == "ptt_holding" and (time.monotonic() - self.voice_down_mono) >= 0.45:
                # A fresh START_SEARCH while in ptt_holding proves the previous HID release was missed
                log_err("Received fresh START_SEARCH while in ptt_holding (missed release); resetting for new press")
                self.pressed_codes.discard(0x09)
                self._cancel_voice("missed_release_repress")
                self._start_voice_session(trigger="ctl", enter_handsfree_immediately=False)
            elif not self.voice_mic_opened and self.voice_open_timer_id is None:
                self.voice_mic_opened = True
                self._write_tx([0x0C, 0x00])
            return True

        if op == 0x04:
            # AUDIO_START: [0x04, reason, codec, stream_id]
            if len(data) >= 3:
                codec = data[2]
                if codec == 0x01:
                    self.sample_rate = 8000
                elif codec in (0x02, 0x03):
                    self.sample_rate = 16000
            stream_id = int(data[3]) if len(data) >= 4 else 0
            self.voice_stream_id = stream_id
            # Safety net: if remote initiates an autonomous HTT stream (reason=0x03) while
            # bridge is still idle, start capturing immediately instead of dropping frames.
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
                emit({"type": "voice_start", "mode": "ptt", "trigger": "audio_start"})
                self._flush_state()
            log_err(f"ATVV AUDIO_START raw={data.hex()} rate={self.sample_rate} sid={stream_id} state={self.voice_state}")
            return True

        if op == 0x0A and len(data) >= 7:
            # ATVV v1.0 AUDIO_SYNC: [0x0A, codec, frame_hi, frame_lo, pred_hi, pred_lo, step_idx]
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
                    # Dropped audio frames detected — resync decoder state immediately
                    self.voice_sync_resyncs += 1
                    self.voice_rx_frames = sync_frame
                    self.voice_decoder.reset(sync_pred, sync_idx)
            return True

        if op == 0x00:
            # AUDIO_STOP from remote
            log_err(f"ATVV AUDIO_STOP raw={data.hex()} state={self.voice_state}")
            if self.voice_state == "hands_free":
                since_hf = time.monotonic() - self.voice_handsfree_at_mono
                if since_hf < 0.8 and self.voice_auto_reopens < 1:
                    self.voice_auto_reopens += 1
                    self.voice_decoder.reset(0, 0)
                    self.voice_rx_frames = 0
                    self.voice_rx_frame_bytes = 0
                    self.voice_pending_syncs.clear()
                    # G9N9N fw 26.0 stalls DMA if MIC_OPEN is sent <120ms after AUDIO_STOP (remote-buddy #422)
                    log_err("Scheduling hands-free MIC_OPEN re-open in 150ms after button-release AUDIO_STOP")
                    self._cancel_timer("voice_reopen_timer_id")
                    self.voice_reopen_timer_id = GLib.timeout_add(150, self._reopen_handsfree_mic_cb)
                else:
                    self._finish_voice_cb(False)
            elif self.voice_state in ("ptt_holding", "pressed_starting"):
                self._finish_voice_cb(False)
            return True

        log_err(f"ATVV CTL other: {data.hex()}")
        return True

    def _reopen_handsfree_mic_cb(self) -> bool:
        self.voice_reopen_timer_id = None
        if self.voice_state == "hands_free" and self.connected:
            self._write_tx([0x0C, 0x00])
        return False

    def _on_rx_io(self, fd: int, condition: int) -> bool:
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            log_err("ATVV RX FD closed/errored")
            if self.connected and not self.stopping:
                self._schedule_attach_retry("rx_fd_hup")
            return False
        try:
            data = os.read(fd, 1024)
        except OSError:
            return True
        if not data:
            return True
        if self.voice_state == "idle":
            return True

        self.voice_last_rx_mono = time.monotonic()

        # Check ATVV v0.4 134-byte headered fallback vs ATVV v1.0 headerless frames
        if len(data) == 134 and self.atvv_version.startswith("0."):
            pred = struct.unpack(">h", data[3:5])[0]
            step_idx = max(0, min(88, data[5]))
            self.voice_decoder.reset(pred, step_idx)
            decoded = self.voice_decoder.decode_bytes(data[6:])
            self.voice_samples.extend(decoded)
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
            # Lightweight energy check (mean abs >= 260 ~= RMS 0.008) for PTT missed-release silence guard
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
        for rec in self.receivers:
            try:
                rec.remove()
            except Exception:
                pass
        self.receivers.clear()
        self._flush_state()
        self.loop.quit()
        return False

    def run(self) -> int:
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                if GLibUnix is not None and hasattr(GLibUnix, "signal_add"):
                    GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, sig, self.stop)
                else:
                    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, self.stop)
            except Exception:
                signal.signal(sig, lambda *_a: GLib.idle_add(self.stop))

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
            log_err("No paired Chromecast Remote found yet; waiting for BlueZ device...")

        emit(
            {
                "type": "ready",
                "mac": self.device_mac,
                "name": self.device_name,
                "connected": self.connected,
                "attached": self.attached,
                "battery": self.battery_level,
            }
        )
        self._flush_state()

        try:
            self.loop.run()
        finally:
            self._release_voice_ble_lock()
            self._detach_gatt("exit")
        return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Google G9N9N BLE HID + ATVV bridge for Friday")
    p.add_argument("--mac", default="", help="Optional remote MAC address (auto-detects paired G9N9N if omitted)")
    p.add_argument("--voice-lock-file", default="", help="Lock file touched during active voice recording for BLE yield")
    p.add_argument("--laifen-state-file", default="", help="Laifen watch-state.json path for instant SIGUSR1 yield")
    p.add_argument("--state-file", default="", help="Optional atomic JSON status file")
    p.add_argument(
        "--lecup-bin",
        default="/usr/local/bin/friday-ble-lecup",
        help="Optional capability-scoped helper to switch BLE connection interval (voice 7.5ms / idle 20ms)",
    )
    p.add_argument("--hold-threshold-ms", type=int, default=700)
    p.add_argument("--max-handsfree-ms", type=int, default=60_000)
    p.add_argument("--max-ptt-ms", type=int, default=20_000)
    p.add_argument("--repeat-delay-ms", type=int, default=380)
    p.add_argument("--repeat-interval-ms", type=int, default=115)
    p.add_argument("--ok-long-press-ms", type=int, default=600)
    return p


def main() -> int:
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    args = build_parser().parse_args()
    bridge = G9N9NBridge(args)
    return bridge.run()


if __name__ == "__main__":
    sys.exit(main())
