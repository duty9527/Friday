package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	evSyn     = 0x00
	evKey     = 0x01
	evMsc     = 0x04
	mscScan   = 0x04
	eviocGrab = 0x40044590
	// EVIOCGKEY(96) reads 768 key-state bits from Linux evdev (covers codes up to 767).
	eviocGKey96 = 0x80604518
)

// Verified against G9N9N (VID 0x18D1 PID 0x9450 fw 26.0) HID Report Map (0x2a4b)
var hidCodeMap = map[byte]string{
	0x01: "power",      // Consumer 0x019E
	0x02: "play_pause", // Consumer 0x00CD
	0x03: "up",         // Consumer 0x0042
	0x04: "down",       // Consumer 0x0043
	0x05: "left",       // Consumer 0x0044
	0x06: "right",      // Consumer 0x0045
	0x07: "ok",         // Consumer 0x0041
	0x08: "mute",       // Consumer 0x00E2
	0x09: "voice",      // Consumer 0x0221 (Assistant / Mic)
	0x0A: "home",       // Consumer 0x0223
	0x0B: "back",       // Consumer 0x0224
	0x0C: "vol_up",     // Consumer 0x00E9
	0x0D: "vol_down",   // Consumer 0x00EA
	0x0E: "youtube",    // Consumer 0x0077
	0x0F: "netflix",    // Consumer 0x0078
	0x10: "app3",       // Consumer 0x0079
	0x11: "input",      // Consumer 0x0089 (Media Select TV -> TV Menu)
}

// Verified against Linux 6.12 kernel hid-input capability bitmap for Chromecast Remote 18d1:9450
var evdevKeyMap = map[uint16]string{
	152: "power",      // KEY_COFFEE
	164: "play_pause", // KEY_PLAYPAUSE
	103: "up",         // KEY_UP
	108: "down",       // KEY_DOWN
	105: "left",       // KEY_LEFT
	106: "right",      // KEY_RIGHT
	353: "ok",         // KEY_SELECT
	113: "mute",       // KEY_MUTE
	217: "voice",      // KEY_SEARCH
	172: "home",       // KEY_HOMEPAGE
	158: "back",       // KEY_BACK
	115: "vol_up",     // KEY_VOLUMEUP
	114: "vol_down",   // KEY_VOLUMEDOWN
	588: "youtube",    // KEY_CAMERA_ACCESS_DISABLE (Consumer 0x0077)
	589: "netflix",    // KEY_CAMERA_ACCESS_TOGGLE (Consumer 0x0078)
	230: "app3",       // KEY_KBDILLUMUP (Consumer 0x0079)
	377: "input",      // KEY_TV (Consumer 0x0089)
}

var keyToEvdevCode = func() map[string]uint16 {
	m := make(map[string]uint16, len(evdevKeyMap))
	for code, name := range evdevKeyMap {
		m[name] = code
	}
	return m
}()

// Raw USB HID Consumer Page (0x0C) usages from EV_MSC/MSC_SCAN as kernel-version-proof backup
var evdevMscScanMap = map[uint32]string{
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

func isRepeatKey(key string) bool {
	switch key {
	case "up", "down", "left", "right", "vol_up", "vol_down":
		return true
	}
	return false
}

func isDirectionalKey(key string) bool {
	switch key {
	case "up", "down", "left", "right":
		return true
	}
	return false
}

func isVolumeKey(key string) bool {
	return key == "vol_up" || key == "vol_down"
}

func isFastNavKey(key string) bool {
	switch key {
	case "up", "down", "left", "right", "ok", "back", "home", "menu", "play_pause", "vol_up", "vol_down":
		return true
	}
	return false
}

type EvdevEvent struct {
	Key   string
	Value int32 // 1 = down, 0 = up, 2 = kernel repeat
}

// ParseEvdevChunk parses raw bytes from Linux 64-bit `/dev/input/eventX` (24 bytes/event).
func ParseEvdevChunk(raw []byte, lastMscScan uint32, hasScan bool) ([]EvdevEvent, uint32, bool) {
	const evSize = 24
	n := len(raw) / evSize
	out := make([]EvdevEvent, 0, n)
	scan := lastMscScan
	validScan := hasScan
	for i := 0; i < n; i++ {
		off := i * evSize
		evType := binary.LittleEndian.Uint16(raw[off+16 : off+18])
		evCode := binary.LittleEndian.Uint16(raw[off+18 : off+20])
		evVal := int32(binary.LittleEndian.Uint32(raw[off+20 : off+24]))
		switch evType {
		case evMsc:
			if evCode == mscScan {
				scan = uint32(evVal)
				validScan = true
			}
		case evKey:
			keyName := evdevKeyMap[evCode]
			if keyName == "" && validScan {
				keyName = evdevMscScanMap[scan]
			}
			if keyName != "" {
				out = append(out, EvdevEvent{Key: keyName, Value: evVal})
			}
		case evSyn:
			scan = 0
			validScan = false
		}
	}
	return out, scan, validScan
}

// QueryEvdevKeyHeld asks the Linux kernel directly via EVIOCGKEY whether a key is physically held.
func QueryEvdevKeyHeld(fd int, key string) (held bool, ok bool) {
	code, exists := keyToEvdevCode[key]
	if !exists || fd < 0 {
		return false, false
	}
	var bits [96]byte
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(eviocGKey96), uintptr(unsafe.Pointer(&bits[0]))); errno != 0 {
		return false, false
	}
	byteIdx := int(code) / 8
	bitMask := byte(1 << (code % 8))
	if byteIdx >= len(bits) {
		return false, false
	}
	return (bits[byteIdx] & bitMask) != 0, true
}

func FindChromecastEvdevPaths(targetMAC string) []string {
	wantMAC := strings.ToLower(strings.TrimSpace(targetMAC))
	entries, _ := filepath.Glob("/sys/class/input/event*/device")
	sort.Strings(entries)
	var matches []string
	for _, devDir := range entries {
		vendor := readTrimmed(filepath.Join(devDir, "id", "vendor"))
		product := readTrimmed(filepath.Join(devDir, "id", "product"))
		name := strings.ToLower(readTrimmed(filepath.Join(devDir, "name")))
		uniq := strings.ToLower(readTrimmed(filepath.Join(devDir, "uniq")))
		isG9N9N := (strings.EqualFold(vendor, "18d1") && strings.EqualFold(product, "9450")) ||
			strings.Contains(name, "chromecast remote")
		if !isG9N9N {
			continue
		}
		if wantMAC != "" && uniq != "" && uniq != wantMAC {
			continue
		}
		evName := filepath.Base(filepath.Dir(devDir))
		matches = append(matches, filepath.Join("/dev/input", evName))
	}
	return matches
}

func readTrimmed(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

type KeyCallbacks struct {
	OnKey              func(key, action string)
	OnVoiceDown        func()
	OnVoiceUp          func()
	IsVoiceActive      func() bool
	OnVoiceCancel      func(reason string)
	IsPhysHeld         func(key string) (held bool, known bool)
	OnRunawayAbort     func(key string, ticks int)
	OnRecoveredRelease func(key string, held time.Duration)
	OnBounceSuppressed func(key string, gap time.Duration)
}

const defaultBounceWindow = 35 * time.Millisecond

type KeyStateMachine struct {
	mu              sync.Mutex
	cb              KeyCallbacks
	okLongPress     time.Duration
	repeatDelay     time.Duration
	repeatInterval  time.Duration
	maxRepeatTicks  int
	bounceWindow    time.Duration
	pressedKeys     map[string]time.Time
	lastRealUpAt    map[string]time.Time
	repeatStopChans map[string]chan struct{}
	okLongTimer     *time.Timer
	okLongFired     bool
	okSuppressed    bool
	lastKeyAtMs     int64
}

func NewKeyStateMachine(cb KeyCallbacks, okLongPressMs, repeatDelayMs, repeatIntervalMs, maxRepeatTicks int) *KeyStateMachine {
	if okLongPressMs < 250 {
		okLongPressMs = 450
	}
	if repeatDelayMs < 150 {
		repeatDelayMs = 380
	}
	if repeatIntervalMs < 60 {
		repeatIntervalMs = 115
	}
	if maxRepeatTicks <= 0 {
		maxRepeatTicks = 25 // hard runaway safety cap (~3.2s max hold)
	}
	return &KeyStateMachine{
		cb:              cb,
		okLongPress:     time.Duration(okLongPressMs) * time.Millisecond,
		repeatDelay:     time.Duration(repeatDelayMs) * time.Millisecond,
		repeatInterval:  time.Duration(repeatIntervalMs) * time.Millisecond,
		maxRepeatTicks:  maxRepeatTicks,
		bounceWindow:    defaultBounceWindow,
		pressedKeys:     make(map[string]time.Time),
		lastRealUpAt:    make(map[string]time.Time),
		repeatStopChans: make(map[string]chan struct{}),
	}
}

func (k *KeyStateMachine) LastKeyAtMs() int64 {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.lastKeyAtMs
}

func (k *KeyStateMachine) IsPressed(key string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	_, ok := k.pressedKeys[key]
	return ok
}

func (k *KeyStateMachine) HasPressedKeys() bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return len(k.pressedKeys) > 0
}

func (k *KeyStateMachine) ClearPressed(key string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	delete(k.pressedKeys, key)
	k.stopRepeatLocked(key)
}

func (k *KeyStateMachine) Reset() {
	k.mu.Lock()
	defer k.mu.Unlock()
	for key := range k.repeatStopChans {
		k.stopRepeatLocked(key)
	}
	if k.okLongTimer != nil {
		k.okLongTimer.Stop()
		k.okLongTimer = nil
	}
	k.okLongFired = false
	k.okSuppressed = false
	clear(k.pressedKeys)
	clear(k.lastRealUpAt)
}

func (k *KeyStateMachine) HandleKeyDown(key string) {
	k.mu.Lock()
	now := time.Now()
	k.lastKeyAtMs = now.UnixMilli()

	// Suppress mechanical switch contact chatter (same key re-pressing <45ms after a real release).
	if key != "voice" && k.bounceWindow > 0 {
		if prevUp, ok := k.lastRealUpAt[key]; ok {
			if gap := now.Sub(prevUp); gap >= 0 && gap < k.bounceWindow {
				k.pressedKeys[key] = now
				if key == "ok" {
					k.okSuppressed = true
				} else if isRepeatKey(key) {
					k.startRepeatLocked(key)
				}
				cb := k.cb.OnBounceSuppressed
				k.mu.Unlock()
				if cb != nil {
					cb(key, gap)
				}
				return
			}
		}
	}

	k.pressedKeys[key] = now

	if key == "voice" {
		k.mu.Unlock()
		if k.cb.OnVoiceDown != nil {
			k.cb.OnVoiceDown()
		}
		return
	}

	if key == "back" && k.cb.IsVoiceActive != nil && k.cb.IsVoiceActive() {
		delete(k.pressedKeys, "voice")
		k.mu.Unlock()
		if k.cb.OnVoiceCancel != nil {
			k.cb.OnVoiceCancel("back_key")
		}
		return
	}

	if key == "ok" {
		if k.okLongTimer != nil {
			k.okLongTimer.Stop()
		}
		k.okLongFired = false
		k.okSuppressed = false
		k.okLongTimer = time.AfterFunc(k.okLongPress, func() {
			k.mu.Lock()
			if _, held := k.pressedKeys["ok"]; !held {
				k.mu.Unlock()
				return
			}
			// Double-check kernel state if evdev is active
			if k.cb.IsPhysHeld != nil {
				if held, known := k.cb.IsPhysHeld("ok"); known && !held {
					delete(k.pressedKeys, "ok")
					k.mu.Unlock()
					if k.cb.OnKey != nil {
						k.cb.OnKey("ok", "press")
					}
					return
				}
			}
			k.okLongFired = true
			k.mu.Unlock()
			if k.cb.OnKey != nil {
				k.cb.OnKey("ok", "long_press")
			}
		})
		k.mu.Unlock()
		return
	}

	if isRepeatKey(key) {
		k.startRepeatLocked(key)
	}
	k.mu.Unlock()

	if k.cb.OnKey != nil {
		k.cb.OnKey(key, "press")
	}
}

func (k *KeyStateMachine) HandleKeyUp(key string) {
	k.handleKeyUp(key, false)
}

func (k *KeyStateMachine) handleKeyUp(key string, synthetic bool) {
	k.mu.Lock()
	delete(k.pressedKeys, key)
	if !synthetic {
		k.lastRealUpAt[key] = time.Now()
	}

	if key == "voice" {
		k.mu.Unlock()
		if k.cb.OnVoiceUp != nil {
			k.cb.OnVoiceUp()
		}
		return
	}

	if key == "ok" {
		wasLong := k.okLongFired
		wasSuppressed := k.okSuppressed
		if k.okLongTimer != nil {
			k.okLongTimer.Stop()
			k.okLongTimer = nil
		}
		k.okLongFired = false
		k.okSuppressed = false
		k.mu.Unlock()
		if !wasLong && !wasSuppressed && k.cb.OnKey != nil {
			k.cb.OnKey("ok", "press")
		}
		return
	}

	if isRepeatKey(key) {
		k.stopRepeatLocked(key)
	}
	k.mu.Unlock()
}

// ProcessGATTHIDReport processes raw BLE HID notification bytes with release-loss recovery.
func (k *KeyStateMachine) ProcessGATTHIDReport(data []byte) {
	if len(data) == 0 {
		return
	}
	now := time.Now()
	newKeys := make(map[string]struct{}, len(data))
	for _, b := range data {
		if b == 0 {
			continue
		}
		if name, ok := hidCodeMap[b]; ok {
			newKeys[name] = struct{}{}
		}
	}

	type recoveredKey struct {
		key  string
		held time.Duration
	}
	var syntheticUps []recoveredKey
	var downs []string
	var ups []string

	k.mu.Lock()
	// Clear stale held non-voice keys (including repeat keys) if a prior [0x00] was lost
	for staleKey, pressedAt := range k.pressedKeys {
		if staleKey == "voice" {
			continue
		}
		staleThreshold := 2500 * time.Millisecond
		if isRepeatKey(staleKey) {
			staleThreshold = 3500 * time.Millisecond
		}
		if now.Sub(pressedAt) >= staleThreshold {
			delete(k.pressedKeys, staleKey)
			k.stopRepeatLocked(staleKey)
			if staleKey == "ok" && k.okLongTimer != nil {
				k.okLongTimer.Stop()
				k.okLongTimer = nil
			}
		}
	}

	// Detect same-key press arriving after a dropped [0x00] release packet.
	// G9N9N hardware sends a single down report and a single [0x00] up report (never periodic
	// repeat packets), so receiving the same key >= 140ms later proves a missed release!
	for key := range newKeys {
		if pressedAt, held := k.pressedKeys[key]; held {
			heldFor := now.Sub(pressedAt)
			if (key == "voice" && heldFor >= 450*time.Millisecond) ||
				(key != "voice" && heldFor >= 140*time.Millisecond) {
				syntheticUps = append(syntheticUps, recoveredKey{key: key, held: heldFor})
			}
		}
	}
	k.mu.Unlock()

	sort.Slice(syntheticUps, func(i, j int) bool { return syntheticUps[i].key < syntheticUps[j].key })
	for _, rec := range syntheticUps {
		if k.cb.OnRecoveredRelease != nil {
			k.cb.OnRecoveredRelease(rec.key, rec.held)
		}
		k.handleKeyUp(rec.key, true)
	}

	k.mu.Lock()
	for key := range newKeys {
		if _, held := k.pressedKeys[key]; !held {
			downs = append(downs, key)
		}
	}
	for key := range k.pressedKeys {
		if _, stillDown := newKeys[key]; !stillDown {
			ups = append(ups, key)
		}
	}
	k.mu.Unlock()

	sort.Strings(downs)
	sort.Strings(ups)
	for _, key := range downs {
		k.HandleKeyDown(key)
	}
	for _, key := range ups {
		k.HandleKeyUp(key)
	}
}

func (k *KeyStateMachine) stopRepeatLocked(key string) {
	if ch, ok := k.repeatStopChans[key]; ok {
		close(ch)
		delete(k.repeatStopChans, key)
	}
}

func (k *KeyStateMachine) startRepeatLocked(key string) {
	k.stopRepeatLocked(key)
	stopCh := make(chan struct{})
	k.repeatStopChans[key] = stopCh
	delay := k.repeatDelay
	interval := k.repeatInterval
	maxTicks := k.maxRepeatTicks

	go func() {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-stopCh:
			return
		case <-timer.C:
		}

		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		for tick := 1; tick <= maxTicks; tick++ {
			if tick > 1 {
				select {
				case <-stopCh:
					return
				case <-ticker.C:
				}
			}

			k.mu.Lock()
			if k.repeatStopChans[key] != stopCh {
				k.mu.Unlock()
				return
			}
			if _, held := k.pressedKeys[key]; !held {
				delete(k.repeatStopChans, key)
				k.mu.Unlock()
				return
			}
			// If kernel evdev is active, verify key is still physically held via EVIOCGKEY!
			if k.cb.IsPhysHeld != nil {
				if held, known := k.cb.IsPhysHeld(key); known && !held {
					delete(k.pressedKeys, key)
					delete(k.repeatStopChans, key)
					k.mu.Unlock()
					return
				}
			}
			k.mu.Unlock()

			if k.cb.OnKey != nil {
				k.cb.OnKey(key, "repeat")
			}
		}

		// Hard runaway safety cap reached: abort stuck repeat cleanly!
		k.mu.Lock()
		if k.repeatStopChans[key] == stopCh {
			delete(k.pressedKeys, key)
			delete(k.repeatStopChans, key)
		}
		k.mu.Unlock()
		if k.cb.OnRunawayAbort != nil {
			k.cb.OnRunawayAbort(key, maxTicks)
		}
	}()
}
