package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNavKeyQueueNeverDropsManualAndCoalescesBursts(t *testing.T) {
	var q NavKeyQueue
	for _, k := range []string{"up", "left", "right", "left", "ok", "back", "menu"} {
		if !q.Enqueue(k, "press", false) {
			t.Fatalf("manual press %s was dropped", k)
		}
	}
	var got []string
	for {
		k, _, cnt, lp, ok := q.PopBatch()
		if !ok {
			break
		}
		got = append(got, k+":"+strconv.Itoa(cnt)+":"+strconv.FormatBool(lp))
	}
	want := "up:1:false,left:1:false,right:1:false,left:1:false,ok:1:false,back:1:false,menu:1:false"
	if strings.Join(got, ",") != want {
		t.Fatalf("got %s, want %s", strings.Join(got, ","), want)
	}

	// Same-direction and volume bursts coalesce cleanly while preserving following OK
	for i := 0; i < 4; i++ {
		q.Enqueue("left", "press", false)
	}
	q.Enqueue("ok", "press", false)
	for i := 0; i < 3; i++ {
		q.Enqueue("vol_up", "press", false)
	}

	k, _, cnt, _, _ := q.PopBatch()
	if k != "left" || cnt != 4 {
		t.Fatalf("got (%s, %d), want (left, 4)", k, cnt)
	}
	k, _, cnt, _, _ = q.PopBatch()
	if k != "ok" || cnt != 1 {
		t.Fatalf("got (%s, %d), want (ok, 1)", k, cnt)
	}
	k, _, cnt, _, _ = q.PopBatch()
	if k != "vol_up" || cnt != 3 {
		t.Fatalf("got (%s, %d), want (vol_up, 3)", k, cnt)
	}

	// Repeat is capped at 1 without dropping manual presses
	if !q.Enqueue("down", "press", false) {
		t.Fatal("manual down dropped")
	}
	if !q.Enqueue("down", "repeat", false) {
		t.Fatal("first repeat dropped")
	}
	if q.Enqueue("down", "repeat", false) {
		t.Fatal("duplicate repeat should be coalesced/dropped")
	}
	if !q.Enqueue("ok", "press", false) {
		t.Fatal("manual ok after repeat dropped")
	}
	k, _, cnt, _, _ = q.PopBatch()
	if k != "down" || cnt != 2 {
		t.Fatalf("got (%s, %d), want (down, 2)", k, cnt)
	}
	k, _, cnt, _, _ = q.PopBatch()
	if k != "ok" || cnt != 1 {
		t.Fatalf("got (%s, %d), want (ok, 1)", k, cnt)
	}
}

func TestKeyStateMachineOK450msAndRunawayRepeatHardCap(t *testing.T) {
	var mu sync.Mutex
	var events []string
	var runawayKey string
	var runawayTicks int
	runawayDone := make(chan struct{}, 1)

	sm := NewKeyStateMachine(KeyCallbacks{
		OnKey: func(key, action string) {
			mu.Lock()
			events = append(events, key+":"+action)
			mu.Unlock()
		},
		OnRunawayAbort: func(key string, ticks int) {
			mu.Lock()
			runawayKey = key
			runawayTicks = ticks
			mu.Unlock()
			select {
			case runawayDone <- struct{}{}:
			default:
			}
		},
	}, 260, 150, 60, 4)
	defer sm.Reset()

	// 1. Short OK tap (< 260ms) -> single press on release
	sm.HandleKeyDown("ok")
	time.Sleep(80 * time.Millisecond)
	sm.HandleKeyUp("ok")

	mu.Lock()
	if strings.Join(events, ",") != "ok:press" {
		t.Fatalf("short OK got %v, want [ok:press]", events)
	}
	events = nil
	mu.Unlock()

	// 2. Long OK hold (>= 260ms) -> long_press once, no extra press on release
	time.Sleep(50 * time.Millisecond)
	sm.HandleKeyDown("ok")
	time.Sleep(320 * time.Millisecond)
	sm.HandleKeyUp("ok")

	mu.Lock()
	if strings.Join(events, ",") != "ok:long_press" {
		t.Fatalf("long OK got %v, want [ok:long_press]", events)
	}
	events = nil
	mu.Unlock()

	// 3. Dropped release on vol_down MUST hit hard runaway cap (4 repeat ticks + 1 initial press) and stop!
	sm.HandleKeyDown("vol_down")
	select {
	case <-runawayDone:
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("runaway repeat safety cap did not trigger")
	}
	time.Sleep(150 * time.Millisecond) // verify zero additional ticks fire after cap

	mu.Lock()
	defer mu.Unlock()
	if runawayKey != "vol_down" || runawayTicks != 4 {
		t.Fatalf("runaway abort got (%s, %d), want (vol_down, 4)", runawayKey, runawayTicks)
	}
	if len(events) != 5 { // 1 press + 4 repeats, NEVER infinite!
		t.Fatalf("expected exactly 5 vol_down events (1 press + 4 capped repeats), got %d: %v", len(events), events)
	}
	if sm.IsPressed("vol_down") {
		t.Fatal("vol_down should be cleared from pressedKeys after runaway abort")
	}
}

func TestGATTMissedReleaseRecoveryForSameKey(t *testing.T) {
	var mu sync.Mutex
	var events []string
	var recovered []string
	sm := NewKeyStateMachine(KeyCallbacks{
		OnKey: func(key, action string) {
			mu.Lock()
			events = append(events, key+":"+action)
			mu.Unlock()
		},
		OnRecoveredRelease: func(key string, _ time.Duration) {
			mu.Lock()
			recovered = append(recovered, key)
			mu.Unlock()
		},
	}, 450, 380, 115, 25)
	defer sm.Reset()

	sm.ProcessGATTHIDReport([]byte{0x0B}) // back down
	if !sm.HasPressedKeys() {
		t.Fatal("expected HasPressedKeys() == true while back is pressed")
	}
	time.Sleep(170 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x0B}) // back down again after dropped [0x00]
	sm.ProcessGATTHIDReport([]byte{0x00})

	// Direction keys (repeat keys) must also recover immediately from a dropped [0x00] release!
	sm.ProcessGATTHIDReport([]byte{0x04}) // down press
	time.Sleep(170 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x04}) // down pressed again after dropped [0x00]
	sm.ProcessGATTHIDReport([]byte{0x00})

	if sm.HasPressedKeys() {
		t.Fatal("expected HasPressedKeys() == false after release")
	}

	mu.Lock()
	defer mu.Unlock()
	if strings.Join(events, ",") != "back:press,back:press,down:press,down:press" {
		t.Fatalf("got %v, want [back:press back:press down:press down:press]", events)
	}
	if strings.Join(recovered, ",") != "back,down" {
		t.Fatalf("recovered=%v, want [back down]", recovered)
	}
}

func TestKeyStateMachineSuppressesMechanicalSwitchBounce(t *testing.T) {
	var mu sync.Mutex
	var events []string
	var bounces []string
	sm := NewKeyStateMachine(KeyCallbacks{
		OnKey: func(key, action string) {
			mu.Lock()
			events = append(events, key+":"+action)
			mu.Unlock()
		},
		OnBounceSuppressed: func(key string, _ time.Duration) {
			mu.Lock()
			bounces = append(bounces, key)
			mu.Unlock()
		},
	}, 450, 380, 115, 25)
	defer sm.Reset()

	// Reproduces 23:51:16 down switch chatter: down -> 16ms -> up -> 2ms -> down -> 90ms -> up
	sm.ProcessGATTHIDReport([]byte{0x04})
	time.Sleep(16 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x00})
	time.Sleep(2 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x04})
	time.Sleep(60 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x00})

	// Deliberate second tap >= 60ms after release MUST fire normally
	time.Sleep(60 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x04})
	time.Sleep(60 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x00})

	// OK bounce also suppresses duplicate release-triggered short press
	sm.ProcessGATTHIDReport([]byte{0x07})
	time.Sleep(15 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x00})
	time.Sleep(5 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x07})
	time.Sleep(40 * time.Millisecond)
	sm.ProcessGATTHIDReport([]byte{0x00})

	mu.Lock()
	defer mu.Unlock()
	if strings.Join(events, ",") != "down:press,down:press,ok:press" {
		t.Fatalf("events=%v, want [down:press down:press ok:press]", events)
	}
	if strings.Join(bounces, ",") != "down,ok" {
		t.Fatalf("bounces=%v, want [down ok]", bounces)
	}
}

func TestParseEvdevChunkAllSpecialKeys(t *testing.T) {
	pack := func(evType, evCode uint16, evVal int32) []byte {
		b := make([]byte, 24)
		binary.LittleEndian.PutUint16(b[16:18], evType)
		binary.LittleEndian.PutUint16(b[18:20], evCode)
		binary.LittleEndian.PutUint32(b[20:24], uint32(evVal))
		return b
	}
	var chunk []byte
	chunk = append(chunk, pack(evMsc, mscScan, 0x0C0077)...)
	chunk = append(chunk, pack(evKey, 588, 1)...)
	chunk = append(chunk, pack(evSyn, 0, 0)...)
	chunk = append(chunk, pack(evKey, 377, 1)...)
	chunk = append(chunk, pack(evKey, 377, 0)...)
	// Unknown kernel code resolved via MSC_SCAN fallback (Netflix 0x0c0078)
	chunk = append(chunk, pack(evMsc, mscScan, 0x0C0078)...)
	chunk = append(chunk, pack(evKey, 999, 1)...)
	chunk = append(chunk, pack(evSyn, 0, 0)...)

	evs, _, hasScan := ParseEvdevChunk(chunk, 0, false)
	if hasScan {
		t.Fatal("expected scan reset after EV_SYN")
	}
	want := []EvdevEvent{
		{Key: "youtube", Value: 1},
		{Key: "input", Value: 1},
		{Key: "input", Value: 0},
		{Key: "netflix", Value: 1},
	}
	if len(evs) != len(want) {
		t.Fatalf("got %+v, want %+v", evs, want)
	}
	for i := range want {
		if evs[i] != want[i] {
			t.Fatalf("event[%d] = %+v, want %+v", i, evs[i], want[i])
		}
	}
}

func TestTVFastClientKeepAliveNativeVolumeAndFallbacks(t *testing.T) {
	var mu sync.Mutex
	var bodies []map[string]any
	var conns atomic.Int32
	var irKeys []string

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-TV-Token") != "secret-tok" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		mu.Lock()
		bodies = append(bodies, b)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		if b["key"] == "menu" {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "detail": "unsupported_native_key:menu"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "via": "helper_uinput"})
	}))
	srv.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			conns.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()

	host, portStr, _ := net.SplitHostPort(srv.Listener.Addr().String())
	port, _ := strconv.Atoi(portStr)

	tmp := t.TempDir()
	_ = os.MkdirAll(filepath.Join(tmp, "mcp", "tv"), 0o700)
	cfgBytes, _ := json.Marshal(TVConfig{
		TVHost:    host,
		AgentPort: port,
		TVToken:   "secret-tok",
		AppAliases: map[string][]string{
			"com.bili.tv.bili_tv_app": {"bilibili"},
		},
	})
	_ = os.WriteFile(filepath.Join(tmp, "mcp", "tv", "config.json"), cfgBytes, 0o600)

	client := NewTVFastClient(NewConfigCache(tmp), "", nil, func(k string) bool {
		mu.Lock()
		irKeys = append(irKeys, k)
		mu.Unlock()
		return true
	})
	defer client.Close()

	client.DispatchKey("vol_up", "press")
	client.DispatchKey("input", "press") // maps to menu -> triggers IR fallback
	client.DispatchKey("mute", "press")  // native hardware uinput mute
	client.DispatchKey("youtube", "press")
	time.Sleep(250 * time.Millisecond)

	mu.Lock()
	defer mu.Unlock()

	var sawVol, sawMenu, sawMute, sawLaunch bool
	for _, b := range bodies {
		if b["action"] == "key" && b["key"] == "vol_up" && b["fast"] == true && b["durationMs"] == float64(45) {
			sawVol = true
		}
		if b["action"] == "key" && b["key"] == "menu" && b["fast"] == true && b["durationMs"] == float64(45) {
			sawMenu = true
		}
		if b["action"] == "key" && b["key"] == "mute" && b["fast"] == true && b["durationMs"] == float64(45) {
			sawMute = true
		}
		if b["action"] == "launch_app" && b["package"] == "com.bili.tv.bili_tv_app" {
			sawLaunch = true
		}
	}
	if !sawVol || !sawMenu || !sawMute || !sawLaunch {
		t.Fatalf("missing expected actions: vol=%v menu=%v mute=%v launch=%v bodies=%+v",
			sawVol, sawMenu, sawMute, sawLaunch, bodies)
	}
	if strings.Join(irKeys, ",") != "menu" {
		t.Fatalf("expected IR fallback [menu], got %v", irKeys)
	}
	if conns.Load() > 3 {
		t.Fatalf("expected keep-alive connection reuse, got %d new TCP conns", conns.Load())
	}
}

func TestFridayVoiceIPCSocketHandoff(t *testing.T) {
	tmp := t.TempDir()
	sockPath := filepath.Join(tmp, "service.sock")
	dataDir := filepath.Join(tmp, "plugins", "tv-remote")

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	received := map[string]map[string]any{}
	done := make(chan struct{})

	go func() {
		defer close(done)
		for i := 0; i < 2; i++ {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadBytes('\n')
			var msg map[string]any
			_ = json.Unmarshal(line, &msg)
			mu.Lock()
			if cmd, ok := msg["command"].(string); ok {
				received[cmd] = msg
			}
			mu.Unlock()
			_, _ = conn.Write([]byte(`{"ok":true}` + "\n"))
			_ = conn.Close()
		}
	}()

	ipc := NewFridayVoiceIPC(tmp, dataDir)
	ipc.NotifyPhaseAsync("listening", "xiaoai-lx06", "lx06")
	ipc.SubmitUtteranceAsync(VoiceUtterancePayload{
		PCMBytes:   make([]byte, 3200),
		SampleRate: 16000,
		DurationMs: 100,
		Mode:       "ptt",
		Frames:     4,
		ChannelID:  "xiaoai-lx06",
		TargetID:   "lx06",
	})

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Friday IPC messages")
	}

	mu.Lock()
	defer mu.Unlock()
	if _, ok := received["tv-remote-voice-phase"]; !ok {
		t.Fatal("missing tv-remote-voice-phase IPC message")
	}
	utt, ok := received["tv-remote-voice-utterance"]
	if !ok {
		t.Fatal("missing tv-remote-voice-utterance IPC message")
	}
	pcmPath, _ := utt["pcmPath"].(string)
	info, err := os.Stat(pcmPath)
	if err != nil || info.Size() != 3200 {
		t.Fatalf("expected 3200-byte PCM file at %q, err=%v", pcmPath, err)
	}
}

func TestAdpcmAndXiaomiIRFrame(t *testing.T) {
	var dec ImaAdpcmDecoder
	dec.Reset(0, 0)
	pcm := dec.DecodeBytes([]byte{0x12, 0x34, 0x89, 0xAB})
	if len(pcm) != 8 {
		t.Fatalf("expected 8 decoded samples, got %d", len(pcm))
	}
	raw := SamplesToPCM16LE(pcm)
	if len(raw) != 16 {
		t.Fatalf("expected 16 PCM bytes, got %d", len(raw))
	}
	ir := EncodeXiaomiIRFrame(0x3C, 0xCC, 2)
	if !strings.HasPrefix(ir, "1000,570,") || strings.Count(ir, "10510") != 2 {
		t.Fatalf("unexpected Xiaomi IR frame: %s", ir)
	}
}
