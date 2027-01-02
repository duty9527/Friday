#!/usr/bin/env python3
"""Unit tests for standalone Friday TV Remote daemon (zero hardware/D-Bus required)."""

from __future__ import annotations

import json
import os
import socket
import struct
import tempfile
import threading
import time
import unittest

import daemon as tvd


class FakeClockScheduler:
    """Deterministic virtual clock and timer scheduler for unit testing."""

    def __init__(self) -> None:
        self.now = 100.0
        self._next_id = 1
        self._timers: dict[int, tuple[float, int, callable]] = {}

    def schedule(self, delay_ms: int, cb) -> int:
        tid = self._next_id
        self._next_id += 1
        self._timers[tid] = (self.now + delay_ms / 1000.0, delay_ms, cb)
        return tid

    def cancel(self, tid: int) -> None:
        self._timers.pop(tid, None)

    def advance_ms(self, delta_ms: int) -> None:
        target = self.now + delta_ms / 1000.0
        while True:
            due = [
                (fire_at, tid, delay_ms, cb)
                for tid, (fire_at, delay_ms, cb) in self._timers.items()
                if fire_at <= target + 1e-9
            ]
            if not due:
                break
            due.sort(key=lambda x: (x[0], x[1]))
            fire_at, tid, delay_ms, cb = due[0]
            self.now = fire_at
            self._timers.pop(tid, None)
            keep = cb()
            if keep:
                self._timers[tid] = (self.now + delay_ms / 1000.0, delay_ms, cb)
        self.now = target


class TestNavKeyQueue(unittest.TestCase):
    def test_manual_presses_never_dropped_and_order_preserved(self) -> None:
        q = tvd.NavKeyQueue()
        for k in ("up", "left", "right", "left", "ok", "back", "menu"):
            self.assertTrue(q.enqueue(k, action="press"))
        out = []
        while True:
            b = q.pop_batch()
            if b is None:
                break
            out.append(b)
        self.assertEqual(
            out,
            [
                ("up", 1, False),
                ("left", 1, False),
                ("right", 1, False),
                ("left", 1, False),
                ("ok", 1, False),
                ("back", 1, False),
                ("menu", 1, False),
            ],
        )

    def test_same_direction_burst_coalesces_but_preserves_ok_after(self) -> None:
        q = tvd.NavKeyQueue()
        for _ in range(4):
            q.enqueue("left", action="press")
        q.enqueue("ok", action="press")
        q.enqueue("down", action="press")
        q.enqueue("down", action="press")

        self.assertEqual(q.pop_batch(), ("left", 4, False))
        self.assertEqual(q.pop_batch(), ("ok", 1, False))
        self.assertEqual(q.pop_batch(), ("down", 2, False))
        self.assertIsNone(q.pop_batch())

    def test_repeat_capped_at_one_without_dropping_manual_press(self) -> None:
        q = tvd.NavKeyQueue()
        self.assertTrue(q.enqueue("right", action="press"))
        self.assertTrue(q.enqueue("right", action="repeat"))
        self.assertFalse(q.enqueue("right", action="repeat"))
        self.assertFalse(q.enqueue("right", action="repeat"))
        # Manual press still accepted even with repeat queued
        self.assertTrue(q.enqueue("ok", action="press"))
        self.assertEqual(q.pop_batch(), ("right", 2, False))
        self.assertEqual(q.pop_batch(), ("ok", 1, False))


class TestRemoteKeyStateMachine(unittest.TestCase):
    def test_ok_450ms_short_vs_long_press(self) -> None:
        sched = FakeClockScheduler()
        emitted: list[tuple[str, str]] = []
        sm = tvd.RemoteKeyStateMachine(
            on_key=lambda k, a: emitted.append((k, a)),
            on_voice_down=lambda: None,
            on_voice_up=lambda: None,
            is_voice_active=lambda: False,
            on_voice_cancel=lambda _r: None,
            schedule_timer=sched.schedule,
            cancel_timer=sched.cancel,
            now_mono=lambda: sched.now,
            ok_long_press_ms=450,
        )

        # Short tap (200ms) -> press on release
        sm.handle_key_down("ok")
        sched.advance_ms(200)
        self.assertEqual(emitted, [])
        sm.handle_key_up("ok")
        self.assertEqual(emitted, [("ok", "press")])

        # Long hold (>= 450ms) -> long_press at 450ms, no duplicate press on release
        emitted.clear()
        sm.handle_key_down("ok")
        sched.advance_ms(450)
        self.assertEqual(emitted, [("ok", "long_press")])
        sched.advance_ms(150)
        sm.handle_key_up("ok")
        self.assertEqual(emitted, [("ok", "long_press")])

    def test_gatt_missed_release_does_not_wedge_same_key(self) -> None:
        sched = FakeClockScheduler()
        emitted: list[tuple[str, str]] = []
        sm = tvd.RemoteKeyStateMachine(
            on_key=lambda k, a: emitted.append((k, a)),
            on_voice_down=lambda: None,
            on_voice_up=lambda: None,
            is_voice_active=lambda: False,
            on_voice_cancel=lambda _r: None,
            schedule_timer=sched.schedule,
            cancel_timer=sched.cancel,
            now_mono=lambda: sched.now,
        )

        # Press Back (0x0B), simulate dropped [0x00] release, press Back again 250ms later
        sm.process_gatt_hid_report(bytes([0x0B]))
        self.assertEqual(emitted, [("back", "press")])
        sched.advance_ms(250)
        sm.process_gatt_hid_report(bytes([0x0B]))
        self.assertEqual(emitted, [("back", "press"), ("back", "press")])


class TestEvdevParsing(unittest.TestCase):
    def test_evdev_key_and_msc_scan_mapping(self) -> None:
        buf = bytearray()
        # YouTube via KEY_CAMERA_ACCESS_DISABLE (588) + MSC_SCAN 0x0c0077
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_MSC, tvd.MSC_SCAN, 0x0C0077)
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_KEY, 588, 1)
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_SYN, 0, 0)
        # Input/Menu via KEY_TV (377)
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_KEY, 377, 1)
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_KEY, 377, 0)
        # Fallback unknown kernel keycode resolved via MSC_SCAN (Netflix 0x0c0078)
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_MSC, tvd.MSC_SCAN, 0x0C0078)
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_KEY, 999, 1)
        buf += tvd.INPUT_EVENT_STRUCT.pack(0, 0, tvd.EV_SYN, 0, 0)

        events, scan = tvd.parse_evdev_chunk(bytes(buf))
        self.assertIsNone(scan)
        self.assertEqual(
            events,
            [
                ("youtube", 1),
                ("input", 1),
                ("input", 0),
                ("netflix", 1),
            ],
        )


class TestTvFastClientAndVoiceIpc(unittest.TestCase):
    def test_fast_key_coalescing_input_menu_and_shortcuts(self) -> None:
        with tempfile.TemporaryDirectory(prefix="friday-tv-remote-py-") as tmp:
            os.makedirs(os.path.join(tmp, "mcp", "tv"), exist_ok=True)
            with open(os.path.join(tmp, "mcp", "tv", "config.json"), "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "tvHost": "192.168.31.182",
                        "agentPort": 8989,
                        "tvToken": "tok",
                        "appAliases": {
                            "com.bili.tv.bili_tv_app": ["bilibili"],
                            "com.huawei.himovceie": ["影视仓"],
                        },
                    },
                    fh,
                )

            calls: list[tuple[str, str, dict | None]] = []
            ir_calls: list[str] = []
            gate = threading.Event()
            first_seen = threading.Event()

            def fake_http(method: str, path: str, body: dict | None, _timeout: float) -> dict:
                calls.append((method, path, body))
                if body and body.get("key") == "left" and not first_seen.is_set():
                    first_seen.set()
                    gate.wait(timeout=1.0)
                if body and body.get("key") == "menu":
                    return {"ok": False, "detail": "unsupported_native_key:menu"}
                return {"ok": True}

            client = tvd.TvFastClient(
                tvd.ConfigCache(tmp),
                http_requester=fake_http,
                ir_sender=lambda k: (ir_calls.append(k), True)[1],
            )
            try:
                client.dispatch_key("left", "press")
                self.assertTrue(first_seen.wait(timeout=1.0))
                # While first left is in flight, tap left 3 more times + input(menu)
                client.dispatch_key("left", "press")
                client.dispatch_key("left", "press")
                client.dispatch_key("left", "press")
                client.dispatch_key("input", "press")
                gate.set()
                client.dispatch_key("youtube", "press")
                time.sleep(0.15)
            finally:
                client.close()

            key_bodies = [b for (_m, p, b) in calls if p == "/act" and b and b.get("action") == "key"]
            self.assertEqual(
                [(b["key"], b["count"], b["fast"]) for b in key_bodies],
                [
                    ("left", 1, True),
                    ("left", 3, True),
                    ("menu", 1, True),
                ],
            )
            self.assertEqual(ir_calls, ["menu"])
            launch_bodies = [b for (_m, p, b) in calls if p == "/act" and b and b.get("action") == "launch_app"]
            self.assertEqual(len(launch_bodies), 1)
            self.assertEqual(launch_bodies[0]["package"], "com.bili.tv.bili_tv_app")

    def test_voice_ipc_writes_pcm_and_notifies_unix_socket(self) -> None:
        with tempfile.TemporaryDirectory(prefix="friday-ipc-test-") as tmp:
            sock_path = os.path.join(tmp, "service.sock")
            data_dir = os.path.join(tmp, "plugins", "tv-remote")
            received: list[dict] = []
            done = threading.Event()

            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(sock_path)
            srv.listen(4)

            def accept_two() -> None:
                for _ in range(2):
                    conn, _ = srv.accept()
                    raw = conn.recv(8192).decode("utf-8").strip()
                    received.append(json.loads(raw))
                    conn.sendall(b'{"ok":true}\n')
                    conn.close()
                srv.close()
                done.set()

            t = threading.Thread(target=accept_two, daemon=True)
            t.start()

            ipc = tvd.FridayVoiceIpcClient(tmp, data_dir)
            ipc.notify_phase_async("listening", "xiaoai-lx06", "lx06")
            ipc.submit_utterance_async(
                pcm_bytes=b"\x01\x02" * 1600,
                sample_rate=16000,
                duration_ms=200,
                mode="ptt",
                frames=7,
                sync_count=1,
                sync_exact=1,
                sync_resyncs=0,
                channel_id="xiaoai-lx06",
                target_id="lx06",
            )
            self.assertTrue(done.wait(timeout=2.0))
            cmds = {m["command"]: m for m in received}
            self.assertIn("tv-remote-voice-phase", cmds)
            self.assertIn("tv-remote-voice-utterance", cmds)
            pcm_path = cmds["tv-remote-voice-utterance"]["pcmPath"]
            self.assertTrue(os.path.isfile(pcm_path))
            self.assertEqual(os.path.getsize(pcm_path), 3200)


if __name__ == "__main__":
    unittest.main()
