package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/godbus/dbus/v5"
	"golang.org/x/sys/unix"
)

const (
	bluezService       = "org.bluez"
	objectManagerIface = "org.freedesktop.DBus.ObjectManager"
	propertiesIface    = "org.freedesktop.DBus.Properties"
	adapterIface       = "org.bluez.Adapter1"
	deviceIface        = "org.bluez.Device1"
	gattCharIface      = "org.bluez.GattCharacteristic1"

	atvvServiceUUID  = "ab5e0001-5a21-4f05-bc7d-af01f617b664"
	atvvTxUUID       = "ab5e0002-5a21-4f05-bc7d-af01f617b664"
	atvvRxUUID       = "ab5e0003-5a21-4f05-bc7d-af01f617b664"
	atvvCtlUUID      = "ab5e0004-5a21-4f05-bc7d-af01f617b664"
	hidReportUUID    = "00002a4d-0000-1000-8000-00805f9b34fb"
	batteryLevelUUID = "00002a19-0000-1000-8000-00805f9b34fb"

	udevRulePath = "/etc/udev/rules.d/99-friday-tv-remote.rules"
)

type DaemonOptions struct {
	Home             string
	MAC              string
	InputMode        string // "gatt" (default, bypasses BlueZ hog-lib EINVAL) or "evdev"
	LecupBin         string
	HoldThresholdMs  int
	MaxHandsfreeMs   int
	MaxPTTMs         int
	OKLongPressMs    int
	RepeatDelayMs    int
	RepeatIntervalMs int
	MaxRepeatTicks   int
}

type fdWatcher struct {
	fd     int
	wakeR  int
	wakeW  int
	mu     sync.Mutex
	closed bool
	done   chan struct{}
}

func startFDWatcher(fd int, bufSize int, onData func([]byte), onHUP func()) (*fdWatcher, error) {
	if err := unix.SetNonblock(fd, true); err != nil {
		return nil, err
	}
	var pipeFDs [2]int
	if err := unix.Pipe2(pipeFDs[:], unix.O_NONBLOCK|unix.O_CLOEXEC); err != nil {
		return nil, err
	}
	w := &fdWatcher{
		fd:    fd,
		wakeR: pipeFDs[0],
		wakeW: pipeFDs[1],
		done:  make(chan struct{}),
	}
	go func() {
		defer close(w.done)
		buf := make([]byte, bufSize)
		pfds := []unix.PollFd{
			{Fd: int32(fd), Events: unix.POLLIN | unix.POLLHUP | unix.POLLERR},
			{Fd: int32(w.wakeR), Events: unix.POLLIN | unix.POLLHUP},
		}
		for {
			pfds[0].Revents = 0
			pfds[1].Revents = 0
			n, err := unix.Poll(pfds, -1)
			if err != nil {
				if err == unix.EINTR {
					continue
				}
				return
			}
			if n <= 0 {
				continue
			}
			if pfds[1].Revents != 0 {
				return
			}
			if pfds[0].Revents&unix.POLLIN != 0 {
				for {
					rn, rerr := unix.Read(fd, buf)
					if rn > 0 {
						cp := make([]byte, rn)
						copy(cp, buf[:rn])
						onData(cp)
					}
					if rerr != nil {
						if rerr == unix.EAGAIN || rerr == unix.EWOULDBLOCK {
							break
						}
						if onHUP != nil {
							onHUP()
						}
						return
					}
					if rn == 0 {
						if onHUP != nil {
							onHUP()
						}
						return
					}
				}
			}
			if pfds[0].Revents&(unix.POLLHUP|unix.POLLERR|unix.POLLNVAL) != 0 {
				if onHUP != nil {
					onHUP()
				}
				return
			}
		}
	}()
	return w, nil
}

func (w *fdWatcher) Stop(closeDataFD bool) {
	if w == nil {
		return
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	_ = unix.Close(w.wakeW)
	w.mu.Unlock()

	<-w.done
	_ = unix.Close(w.wakeR)
	if closeDataFD && w.fd >= 0 {
		_ = unix.Close(w.fd)
	}
}

type syncState struct {
	pred    int
	stepIdx int
}

type StandaloneDaemon struct {
	opts             DaemonOptions
	fridayHome       string
	repoRoot         string
	dataDir          string
	activeLockFile   string
	voiceLockFile    string
	laifenStateFile  string
	stateFile        string
	legacyBridgeFile string
	lockPath         string
	lockFile         *os.File

	cfgCache *ConfigCache
	tvClient *TVFastClient
	voiceIPC *FridayVoiceIPC
	keys     *KeyStateMachine

	bus        *dbus.Conn
	stopCh     chan struct{}
	stopOnce   sync.Once
	attachMu   sync.Mutex
	hidPackets atomic.Uint64

	mu                sync.Mutex
	stopping          bool
	targetMAC         string
	devicePath        dbus.ObjectPath
	deviceMAC         string
	deviceName        string
	connected         bool
	attached          bool
	batteryLevel      *int
	atvvVersion       string
	sampleRate        int
	bytesPerFrame     int
	lecupVoiceApplied bool
	bleProfile        string
	bleBoostInFlight  bool
	lastAutoConnect   time.Time
	autoConnectTimer  *time.Timer
	idleProfileTimer  *time.Timer
	lastHIDDownAt     time.Time
	lastHIDDownKey    string

	txPath   dbus.ObjectPath
	rxPath   dbus.ObjectPath
	ctlPath  dbus.ObjectPath
	hidPath  dbus.ObjectPath
	battPath dbus.ObjectPath

	hidWatcher  *fdWatcher
	ctlWatcher  *fdWatcher
	rxWatcher   *fdWatcher
	attachGen   uint64
	attachRetry int

	lastZombieDisconnect time.Time
	zombieFlushes        int
	lastAdapterReset     time.Time
	adapterRestorePath   dbus.ObjectPath
	adapterRestoreTimer  *time.Timer
	attachRetryTimer     *time.Timer
	battReadTimer        *time.Timer
	evdevFallbackTimer   *time.Timer

	// Kernel evdev input state
	evdevFD         int
	evdevPath       string
	evdevWatcher    *fdWatcher
	evdevLastScan   uint32
	evdevHasScan    bool
	evdevExpected   bool
	inotifyWatcher  *fdWatcher
	inotifyFD       int

	// Voice state machine (guarded by mu)
	voiceState       string // idle | pressed_starting | ptt_holding | hands_free | stopping_wait_release | finishing
	voiceDownAt      time.Time
	voiceHandsfreeAt time.Time
	voiceAutoReopens int
	voiceMicOpened   bool
	voiceOpenRetries int
	voiceStreamID    byte
	voiceModeLabel   string
	voiceDecoder     ImaAdpcmDecoder
	voiceSamples     []int16
	voiceRxFrames    int
	voiceRxFrameByte int
	voiceSyncCount   int
	voiceSyncExact   int
	voiceSyncResyncs int
	voicePendingSync map[int]syncState
	voiceLastRxAt    time.Time
	voiceSawSpeech   bool
	voiceLastSpeech  time.Time
	lastVoiceAtMs    int64

	voiceOpenTimer     *time.Timer
	voiceReopenTimer   *time.Timer
	voiceHoldTimer     *time.Timer
	voiceExtendStop    chan struct{}
	voiceMaxTimer      *time.Timer
	voiceFinishTimer   *time.Timer
	voiceWatchdogStop  chan struct{}
	voiceSessionGen    uint64
}

func NewStandaloneDaemon(opts DaemonOptions) *StandaloneDaemon {
	fridayHome := ResolveFridayHome(opts.Home)
	dataDir := filepath.Join(fridayHome, "plugins", "tv-remote")
	_ = os.MkdirAll(dataDir, 0o700)

	exePath, _ := os.Executable()
	repoRoot := ""
	if exePath != "" {
		// Expected layout: <repo>/tools/tv-remote-go/build/friday-tv-remote
		cand := filepath.Clean(filepath.Join(filepath.Dir(exePath), "..", "..", ".."))
		if _, err := os.Stat(filepath.Join(cand, "tools", "tv-root-helper")); err == nil {
			repoRoot = cand
		}
	}
	if repoRoot == "" {
		if cwd, err := os.Getwd(); err == nil {
			if _, err := os.Stat(filepath.Join(cwd, "tools", "tv-root-helper")); err == nil {
				repoRoot = cwd
			}
		}
	}

	cfgCache := NewConfigCache(fridayHome)
	rcfg := cfgCache.GetRemoteConfig()

	targetMAC := strings.ToUpper(strings.TrimSpace(opts.MAC))
	if targetMAC == "" {
		targetMAC = strings.ToUpper(strings.TrimSpace(rcfg.MAC))
	}
	if rcfg.HoldThresholdMs >= 250 {
		opts.HoldThresholdMs = rcfg.HoldThresholdMs
	}
	if rcfg.MaxHandsfreeMs >= 10000 {
		opts.MaxHandsfreeMs = rcfg.MaxHandsfreeMs
	}
	if rcfg.MaxPTTMs >= 5000 {
		opts.MaxPTTMs = rcfg.MaxPTTMs
	}
	if rcfg.OKLongPressMs >= 250 {
		opts.OKLongPressMs = rcfg.OKLongPressMs
	}
	if rcfg.RepeatDelayMs >= 150 {
		opts.RepeatDelayMs = rcfg.RepeatDelayMs
	}
	if rcfg.RepeatIntervalMs >= 60 {
		opts.RepeatIntervalMs = rcfg.RepeatIntervalMs
	}

	inputMode := strings.ToLower(strings.TrimSpace(opts.InputMode))
	if inputMode != "evdev" {
		inputMode = "gatt"
	}
	opts.InputMode = inputMode
	_, udevErr := os.Stat(udevRulePath)

	d := &StandaloneDaemon{
		opts:             opts,
		fridayHome:       fridayHome,
		repoRoot:         repoRoot,
		dataDir:          dataDir,
		activeLockFile:   filepath.Join(dataDir, "ble-active.lock"),
		voiceLockFile:    filepath.Join(dataDir, "ble-voice.lock"),
		laifenStateFile:  filepath.Join(fridayHome, "plugins", "laifen", "watch-state.json"),
		stateFile:        filepath.Join(dataDir, "daemon-state.json"),
		legacyBridgeFile: filepath.Join(dataDir, "bridge-state.json"),
		lockPath:         filepath.Join(dataDir, "daemon.lock"),
		cfgCache:         cfgCache,
		tvClient:         NewTVFastClient(cfgCache, repoRoot, nil, nil),
		voiceIPC:         NewFridayVoiceIPC(fridayHome, dataDir),
		stopCh:           make(chan struct{}),
		targetMAC:        targetMAC,
		deviceMAC:        targetMAC,
		atvvVersion:      "1.0",
		sampleRate:       16000,
		bytesPerFrame:    240,
		evdevFD:          -1,
		inotifyFD:        -1,
		evdevExpected:    inputMode == "evdev" && udevErr == nil,
		voiceState:       "idle",
		voiceModeLabel:   "ptt",
		voicePendingSync: make(map[int]syncState),
	}

	d.keys = NewKeyStateMachine(
		KeyCallbacks{
			OnKey: func(key, action string) {
				d.tvClient.DispatchKey(key, action)
			},
			OnVoiceDown: d.onVoiceKeyDown,
			OnVoiceUp:   d.onVoiceKeyUp,
			IsVoiceActive: func() bool {
				d.mu.Lock()
				defer d.mu.Unlock()
				return d.voiceState == "hands_free" || d.voiceState == "pressed_starting" || d.voiceState == "ptt_holding"
			},
			OnVoiceCancel: d.cancelVoice,
			IsPhysHeld: func(key string) (bool, bool) {
				d.mu.Lock()
				fd := d.evdevFD
				d.mu.Unlock()
				if fd < 0 {
					return false, false
				}
				return QueryEvdevKeyHeld(fd, key)
			},
			OnRunawayAbort: func(key string, ticks int) {
				log.Printf("Safety cap stopped runaway repeat on key=%s after %d ticks", key, ticks)
			},
			OnRecoveredRelease: func(key string, held time.Duration) {
				log.Printf("HID recovered missed release for key=%s (held=%dms)", key, held.Milliseconds())
			},
			OnBounceSuppressed: func(key string, gap time.Duration) {
				log.Printf("HID suppressed switch bounce on key=%s (gap=%dms)", key, gap.Milliseconds())
			},
		},
		opts.OKLongPressMs,
		opts.RepeatDelayMs,
		opts.RepeatIntervalMs,
		opts.MaxRepeatTicks,
	)

	return d
}

func (d *StandaloneDaemon) acquireDaemonLock() error {
	f, err := os.OpenFile(d.lockPath, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		return fmt.Errorf("another friday-tv-remote daemon already holds %s", d.lockPath)
	}
	_ = f.Truncate(0)
	_, _ = f.Seek(0, 0)
	_, _ = f.WriteString(fmt.Sprintf("%d\n", os.Getpid()))
	_ = f.Sync()
	d.lockFile = f
	return nil
}

func (d *StandaloneDaemon) releaseDaemonLock() {
	if d.lockFile != nil {
		_ = unix.Flock(int(d.lockFile.Fd()), unix.LOCK_UN)
		_ = d.lockFile.Close()
		d.lockFile = nil
	}
}

func (d *StandaloneDaemon) inputSourceLocked() string {
	if d.evdevFD >= 0 {
		return "evdev"
	}
	if d.hidWatcher != nil {
		return "gatt"
	}
	return "none"
}

func (d *StandaloneDaemon) flushState() {
	d.mu.Lock()
	var evPath any = nil
	if d.evdevPath != "" {
		evPath = d.evdevPath
	}
	var lastKey any = nil
	if lk := d.keys.LastKeyAtMs(); lk > 0 {
		lastKey = lk
	}
	var lastVoice any = nil
	if d.lastVoiceAtMs > 0 {
		lastVoice = d.lastVoiceAtMs
	}
	payload := map[string]any{
		"pid":         os.Getpid(),
		"runtime":     "go",
		"mode":        "standalone",
		"inputSource": d.inputSourceLocked(),
		"evdevPath":   evPath,
		"mac":         d.deviceMAC,
		"name":        d.deviceName,
		"connected":   d.connected,
		"attached":    d.attached || d.evdevFD >= 0,
		"battery":     d.batteryLevel,
		"atvvVersion": d.atvvVersion,
		"sampleRate":  d.sampleRate,
		"voiceState":  d.voiceState,
		"lastKeyAt":   lastKey,
		"lastVoiceAt": lastVoice,
		"lastTvRttMs": d.tvClient.LastRTTMs(),
		"hidPackets":  d.hidPackets.Load(),
		"bleProfile":  d.bleProfile,
		"updatedAt":   time.Now().UnixMilli(),
	}
	d.mu.Unlock()
	AtomicWriteJSON(d.stateFile, payload)
	AtomicWriteJSON(d.legacyBridgeFile, payload)
}

// ── Linux evdev + inotify ───────────────────────────────────────────────────

func (d *StandaloneDaemon) setupInotify() {
	ifd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		log.Printf("inotify unavailable (%v); will probe evdev on BlueZ connect", err)
		return
	}
	_, err = unix.InotifyAddWatch(ifd, "/dev/input", unix.IN_CREATE|unix.IN_ATTRIB|unix.IN_MOVED_TO)
	if err != nil {
		_ = unix.Close(ifd)
		log.Printf("inotify watch /dev/input failed: %v", err)
		return
	}
	w, err := startFDWatcher(ifd, 4096, func(_ []byte) {
		d.mu.Lock()
		need := !d.stopping && d.evdevFD < 0
		d.mu.Unlock()
		if need {
			d.tryAttachEvdev()
		}
	}, nil)
	if err != nil {
		_ = unix.Close(ifd)
		return
	}
	d.mu.Lock()
	d.inotifyFD = ifd
	d.inotifyWatcher = w
	d.mu.Unlock()
	log.Printf("Watching /dev/input via inotify for instant Chromecast Remote evdev attach")
}

func (d *StandaloneDaemon) closeEvdev() {
	d.mu.Lock()
	w := d.evdevWatcher
	fd := d.evdevFD
	d.evdevWatcher = nil
	d.evdevFD = -1
	d.evdevPath = ""
	d.evdevLastScan = 0
	d.evdevHasScan = false
	d.mu.Unlock()

	if w != nil {
		w.Stop(false)
	}
	if fd >= 0 {
		_, _, _ = unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(eviocGrab), 0)
		_ = unix.Close(fd)
	}
}

func (d *StandaloneDaemon) tryAttachEvdev() bool {
	if d.opts.InputMode != "evdev" {
		return false
	}
	d.mu.Lock()
	if d.evdevFD >= 0 || d.stopping {
		already := d.evdevFD >= 0
		d.mu.Unlock()
		return already
	}
	targetMAC := d.targetMAC
	d.mu.Unlock()

	for _, path := range FindChromecastEvdevPaths(targetMAC) {
		fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if err != nil {
			continue
		}
		grabbed := false
		if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(eviocGrab), 1); errno == 0 {
			grabbed = true
		}

		w, err := startFDWatcher(fd, 24*32, func(raw []byte) {
			d.mu.Lock()
			events, nextScan, hasScan := ParseEvdevChunk(raw, d.evdevLastScan, d.evdevHasScan)
			d.evdevLastScan = nextScan
			d.evdevHasScan = hasScan
			d.mu.Unlock()
			for _, ev := range events {
				switch ev.Value {
				case 1:
					d.keys.HandleKeyDown(ev.Key)
				case 0:
					d.keys.HandleKeyUp(ev.Key)
				}
			}
		}, func() {
			log.Printf("evdev input closed (%s)", path)
			go func() {
				d.closeEvdev()
				d.keys.Reset()
				d.flushState()
			}()
		})
		if err != nil {
			_, _, _ = unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(eviocGrab), 0)
			_ = unix.Close(fd)
			continue
		}

		d.mu.Lock()
		if d.evdevFD >= 0 || d.stopping {
			d.mu.Unlock()
			w.Stop(false)
			_, _, _ = unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(eviocGrab), 0)
			_ = unix.Close(fd)
			return d.evdevFD >= 0
		}
		d.evdevFD = fd
		d.evdevPath = path
		d.evdevWatcher = w
		d.evdevExpected = true
		if d.evdevFallbackTimer != nil {
			d.evdevFallbackTimer.Stop()
			d.evdevFallbackTimer = nil
		}
		hadGATTHID := d.hidWatcher != nil
		isConn := d.connected
		d.mu.Unlock()

		log.Printf("Attached kernel evdev input: %s (grabbed=%v)", path, grabbed)
		if hadGATTHID {
			log.Printf("Upgraded live from GATT HID fallback to kernel evdev; releasing GATT HID notify FD")
			d.detachGATT("upgrade_to_evdev")
			if isConn {
				d.attachGATT()
			}
		}
		d.flushState()
		return true
	}
	return false
}

// ── BLE LE connection profile & Laifen yield ────────────────────────────────

func (d *StandaloneDaemon) adapterDevIDLocked() int {
	p := string(d.devicePath)
	if p != "" {
		base := filepath.Base(filepath.Dir(p))
		if strings.HasPrefix(base, "hci") {
			if id, err := strconv.Atoi(base[3:]); err == nil && id >= 0 && id <= 15 {
				return id
			}
		}
	}
	return 0
}

func (d *StandaloneDaemon) setBLEConnProfile(mode string) bool {
	d.mu.Lock()
	mac := d.deviceMAC
	conn := d.connected
	devID := d.adapterDevIDLocked()
	if mode == "voice" && d.idleProfileTimer != nil {
		d.idleProfileTimer.Stop()
		d.idleProfileTimer = nil
	}
	d.mu.Unlock()
	if mac == "" || !conn {
		return false
	}
	via, err := ApplyBLEConnUpdate(mode, mac, devID, d.opts.LecupBin)
	if err != nil {
		log.Printf("BLE LE connection profile %s skipped: %v", mode, err)
		return false
	}
	d.mu.Lock()
	d.lecupVoiceApplied = (mode == "voice")
	d.bleProfile = mode
	d.mu.Unlock()
	log.Printf("BLE LE connection profile -> %s (%s via %s)", mode, mac, via)
	return true
}

const idleProfileRelaxDelay = 12 * time.Second

// scheduleIdleProfileRelax transitions the link to G9N9N's native resilient idle profile
// (20ms / Latency=10 / 10s supervision timeout) once the remote has been completely quiet
// (no active voice, no keys held, >=12s since last keypress). During active browsing it
// stays in crisp 7.5ms / Latency=0 so keys never bunch up and voice opens in ~60ms, while
// deep idle prevents Connection Timeout drops and cuts idle radio wakeups ~29x.
func (d *StandaloneDaemon) scheduleIdleProfileRelax(delay time.Duration) {
	d.mu.Lock()
	if d.stopping || !d.connected {
		d.mu.Unlock()
		return
	}
	if d.idleProfileTimer != nil {
		d.idleProfileTimer.Stop()
	}
	gen := d.attachGen
	d.idleProfileTimer = time.AfterFunc(delay, func() {
		d.tryRelaxToIdleProfile(gen)
	})
	d.mu.Unlock()
}

func (d *StandaloneDaemon) tryRelaxToIdleProfile(gen uint64) {
	d.mu.Lock()
	if d.stopping || !d.connected || d.attachGen != gen {
		d.mu.Unlock()
		return
	}
	if d.voiceState != "idle" {
		d.mu.Unlock()
		return
	}
	if d.bleProfile == "idle" {
		d.idleProfileTimer = nil
		d.mu.Unlock()
		return
	}
	d.mu.Unlock()

	// Never send HCI_LE_Connection_Update while the user is actively browsing
	lastKeyMs := d.keys.LastKeyAtMs()
	if d.keys.HasPressedKeys() {
		d.scheduleIdleProfileRelax(idleProfileRelaxDelay)
		return
	}
	if lastKeyMs > 0 {
		elapsed := time.Since(time.UnixMilli(lastKeyMs))
		if elapsed < idleProfileRelaxDelay {
			rem := idleProfileRelaxDelay - elapsed
			if rem < 2*time.Second {
				rem = 2 * time.Second
			}
			d.scheduleIdleProfileRelax(rem)
			return
		}
	}
	if d.setBLEConnProfile("idle") {
		d.flushState()
	}
}

// boostActiveBLEProfileAsync upgrades an idle (20ms/Latency=10) link back to crisp
// 7.5ms / Latency=0 right after a keypress is released (never mid-hold), eliminating
// 220ms key bunching and cold voice lag for the rest of the browsing session.
func (d *StandaloneDaemon) boostActiveBLEProfileAsync() {
	d.mu.Lock()
	if d.stopping || !d.connected || d.voiceState != "idle" || d.bleProfile == "voice" || d.bleBoostInFlight {
		d.mu.Unlock()
		return
	}
	d.bleBoostInFlight = true
	d.mu.Unlock()

	go func() {
		defer func() {
			d.mu.Lock()
			d.bleBoostInFlight = false
			d.mu.Unlock()
		}()
		if d.setBLEConnProfile("voice") {
			d.scheduleIdleProfileRelax(idleProfileRelaxDelay)
			d.flushState()
		}
	}()
}

func (d *StandaloneDaemon) onGATTHIDReport(data []byte) {
	pktNum := d.hidPackets.Add(1)
	isRelease := false
	if len(data) > 0 {
		var names []string
		for _, b := range data {
			if b == 0 {
				continue
			}
			if name, ok := hidCodeMap[b]; ok {
				names = append(names, name)
			} else {
				names = append(names, fmt.Sprintf("0x%02x", b))
			}
		}
		now := time.Now()
		if len(names) > 0 {
			label := strings.Join(names, "+")
			d.mu.Lock()
			d.lastHIDDownAt = now
			d.lastHIDDownKey = label
			d.mu.Unlock()
			log.Printf("HID #%d raw=%x (%s down)", pktNum, data, label)
		} else {
			isRelease = true
			d.mu.Lock()
			prevKey := d.lastHIDDownKey
			prevAt := d.lastHIDDownAt
			d.lastHIDDownKey = ""
			d.mu.Unlock()
			if prevKey != "" && !prevAt.IsZero() {
				log.Printf("HID #%d raw=%x (%s up held=%dms)", pktNum, data, prevKey, now.Sub(prevAt).Milliseconds())
			} else {
				log.Printf("HID #%d raw=%x (up)", pktNum, data)
			}
		}
	}
	d.keys.ProcessGATTHIDReport(data)

	// Keep link crisp while actively browsing, and boost out of idle right after release.
	d.mu.Lock()
	voiceIdle := d.voiceState == "idle"
	profile := d.bleProfile
	d.mu.Unlock()
	if voiceIdle {
		d.scheduleIdleProfileRelax(idleProfileRelaxDelay)
		if isRelease && profile != "voice" && !d.keys.HasPressedKeys() {
			d.boostActiveBLEProfileAsync()
		}
	}
}

func (d *StandaloneDaemon) signalLaifenWatcher() {
	raw, err := os.ReadFile(d.laifenStateFile)
	if err != nil {
		return
	}
	var st struct {
		PID int `json:"pid"`
	}
	if json.Unmarshal(raw, &st) == nil && st.PID > 1 && st.PID != os.Getpid() {
		_ = syscall.Kill(st.PID, syscall.SIGUSR1)
	}
}

func (d *StandaloneDaemon) acquireActiveBLELock(notify bool) {
	_ = os.MkdirAll(d.dataDir, 0o700)
	_ = os.WriteFile(d.activeLockFile, []byte(fmt.Sprintf("g9n9n-active pid=%d ts=%d\n", os.Getpid(), time.Now().UnixMilli())), 0o600)
	if notify {
		d.signalLaifenWatcher()
	}
}

func (d *StandaloneDaemon) releaseActiveBLELock() {
	_ = os.Remove(d.activeLockFile)
	d.signalLaifenWatcher()
}

func (d *StandaloneDaemon) acquireVoiceBLELock() {
	_ = os.MkdirAll(d.dataDir, 0o700)
	_ = os.WriteFile(d.voiceLockFile, []byte(fmt.Sprintf("g9n9n-voice pid=%d ts=%d\n", os.Getpid(), time.Now().UnixMilli())), 0o600)
	d.signalLaifenWatcher()
}

func (d *StandaloneDaemon) releaseVoiceBLELock() {
	_ = os.Remove(d.voiceLockFile)
	d.signalLaifenWatcher()
}

// ── BlueZ D-Bus discovery & GATT attachment ─────────────────────────────────

type managedObjects map[dbus.ObjectPath]map[string]map[string]dbus.Variant

func (d *StandaloneDaemon) getManagedObjects() (managedObjects, error) {
	obj := d.bus.Object(bluezService, dbus.ObjectPath("/"))
	var objs managedObjects
	if err := obj.Call(objectManagerIface+".GetManagedObjects", 0).Store(&objs); err != nil {
		return nil, err
	}
	return objs, nil
}

func variantString(m map[string]dbus.Variant, key string) string {
	v, ok := m[key]
	if !ok {
		return ""
	}
	s, _ := v.Value().(string)
	return s
}

func variantBool(m map[string]dbus.Variant, key string) bool {
	v, ok := m[key]
	if !ok {
		return false
	}
	b, _ := v.Value().(bool)
	return b
}

func variantStringSlice(m map[string]dbus.Variant, key string) []string {
	v, ok := m[key]
	if !ok {
		return nil
	}
	ss, _ := v.Value().([]string)
	return ss
}

func (d *StandaloneDaemon) matchesDevice(props map[string]dbus.Variant) bool {
	addr := strings.ToUpper(variantString(props, "Address"))
	if d.targetMAC != "" {
		return addr == d.targetMAC
	}
	if !variantBool(props, "Paired") {
		return false
	}
	for _, u := range variantStringSlice(props, "UUIDs") {
		if strings.EqualFold(u, atvvServiceUUID) {
			return true
		}
	}
	modalias := strings.ToLower(variantString(props, "Modalias"))
	if strings.Contains(modalias, "v18d1p9450") {
		return true
	}
	name := strings.ToLower(variantString(props, "Name"))
	alias := strings.ToLower(variantString(props, "Alias"))
	return strings.Contains(name, "chromecast remote") || strings.Contains(alias, "chromecast remote") ||
		strings.Contains(name, "google tv")
}

func (d *StandaloneDaemon) locateDevice() (dbus.ObjectPath, map[string]dbus.Variant) {
	objs, err := d.getManagedObjects()
	if err != nil {
		return "", nil
	}
	for p, ifaces := range objs {
		props, ok := ifaces[deviceIface]
		if !ok {
			continue
		}
		if d.matchesDevice(props) {
			return p, props
		}
	}
	return "", nil
}

func (d *StandaloneDaemon) acquireNotifyFD(charPath dbus.ObjectPath) (int, error) {
	obj := d.bus.Object(bluezService, charPath)
	var ufd dbus.UnixFD
	var mtu uint16
	err := obj.Call(gattCharIface+".AcquireNotify", 0, map[string]dbus.Variant{}).Store(&ufd, &mtu)
	if err != nil {
		return -1, err
	}
	return int(ufd), nil
}

func (d *StandaloneDaemon) writeTX(payload []byte) bool {
	d.mu.Lock()
	txPath := d.txPath
	conn := d.connected
	d.mu.Unlock()
	if txPath == "" || !conn {
		return false
	}
	obj := d.bus.Object(bluezService, txPath)
	opts := map[string]dbus.Variant{
		"type": dbus.MakeVariant("command"),
	}
	if err := obj.Call(gattCharIface+".WriteValue", 0, payload, opts).Err; err != nil {
		log.Printf("ATVV TX write %x failed: %v", payload, err)
		return false
	}
	return true
}

func (d *StandaloneDaemon) detachGATT(reason string) {
	d.mu.Lock()
	d.attachGen++
	if d.attachRetryTimer != nil {
		d.attachRetryTimer.Stop()
		d.attachRetryTimer = nil
	}
	if d.battReadTimer != nil {
		d.battReadTimer.Stop()
		d.battReadTimer = nil
	}
	if d.evdevFallbackTimer != nil {
		d.evdevFallbackTimer.Stop()
		d.evdevFallbackTimer = nil
	}
	if d.idleProfileTimer != nil {
		d.idleProfileTimer.Stop()
		d.idleProfileTimer = nil
	}
	if d.evdevFD < 0 {
		d.keys.Reset()
	}
	d.lecupVoiceApplied = false
	d.bleProfile = ""
	hw, cw, rw := d.hidWatcher, d.ctlWatcher, d.rxWatcher
	d.hidWatcher, d.ctlWatcher, d.rxWatcher = nil, nil, nil
	d.attached = false
	voiceActive := d.voiceState != "idle"
	d.mu.Unlock()

	hw.Stop(true)
	cw.Stop(true)
	rw.Stop(true)

	if voiceActive {
		d.finalizeVoiceOnDisconnect(reason)
	}
}

func (d *StandaloneDaemon) discoverGATTPathsLocked() error {
	if d.txPath != "" && d.rxPath != "" && d.ctlPath != "" && d.hidPath != "" {
		return nil
	}
	devPath := d.devicePath
	if devPath == "" {
		return fmt.Errorf("missing devicePath")
	}
	d.mu.Unlock()
	objs, err := d.getManagedObjects()
	d.mu.Lock()
	if err != nil {
		return err
	}
	prefix := string(devPath) + "/"
	paths := make([]string, 0, len(objs))
	for p := range objs {
		if strings.HasPrefix(string(p), prefix) {
			paths = append(paths, string(p))
		}
	}
	sort.Strings(paths)
	for _, sp := range paths {
		ifaces := objs[dbus.ObjectPath(sp)]
		cprops, ok := ifaces[gattCharIface]
		if !ok {
			continue
		}
		uuid := strings.ToLower(variantString(cprops, "UUID"))
		switch uuid {
		case atvvTxUUID:
			d.txPath = dbus.ObjectPath(sp)
		case atvvRxUUID:
			d.rxPath = dbus.ObjectPath(sp)
		case atvvCtlUUID:
			d.ctlPath = dbus.ObjectPath(sp)
		case hidReportUUID:
			if d.hidPath == "" {
				d.hidPath = dbus.ObjectPath(sp)
			}
		case batteryLevelUUID:
			d.battPath = dbus.ObjectPath(sp)
		}
	}
	if d.hidPath == "" || d.txPath == "" || d.rxPath == "" || d.ctlPath == "" {
		return fmt.Errorf("missing GATT chars hid=%v tx=%v rx=%v ctl=%v",
			d.hidPath != "", d.txPath != "", d.rxPath != "", d.ctlPath != "")
	}
	return nil
}

func (d *StandaloneDaemon) attachGATT() {
	d.attachMu.Lock()
	defer d.attachMu.Unlock()

	d.mu.Lock()
	if d.stopping || d.devicePath == "" || !d.connected {
		d.mu.Unlock()
		return
	}
	// Guard against duplicate Connected + ServicesResolved signals tearing down a live hidFD
	if d.attached && (d.hidWatcher != nil || d.evdevFD >= 0) && d.ctlWatcher != nil && d.rxWatcher != nil {
		d.mu.Unlock()
		return
	}
	d.mu.Unlock()

	// Pause laifen active BLE scanning while the remote is connected so Intel 3165 has clean radio slots
	d.acquireActiveBLELock(true)

	d.detachGATT("")
	evdevReady := d.tryAttachEvdev()

	d.mu.Lock()
	if d.stopping || !d.connected {
		d.mu.Unlock()
		return
	}
	if err := d.discoverGATTPathsLocked(); err != nil {
		d.mu.Unlock()
		d.scheduleAttachRetry(err.Error())
		return
	}
	hidPath, ctlPath, rxPath, battPath := d.hidPath, d.ctlPath, d.rxPath, d.battPath
	needGATTHID := !evdevReady && !d.evdevExpected
	gen := d.attachGen
	d.mu.Unlock()

	var hidFD, ctlFD, rxFD = -1, -1, -1
	var err error
	cleanup := func() {
		if hidFD >= 0 {
			_ = unix.Close(hidFD)
		}
		if ctlFD >= 0 {
			_ = unix.Close(ctlFD)
		}
		if rxFD >= 0 {
			_ = unix.Close(rxFD)
		}
	}

	// Acquire HID FIRST in GATT fallback mode to minimize wakeup first-key race window.
	if needGATTHID && hidPath != "" {
		hidFD, err = d.acquireNotifyFD(hidPath)
		if err != nil {
			d.clearCachedGATTPaths()
			d.scheduleAttachRetry(err.Error())
			return
		}
	}
	ctlFD, err = d.acquireNotifyFD(ctlPath)
	if err != nil {
		cleanup()
		d.clearCachedGATTPaths()
		d.scheduleAttachRetry(err.Error())
		return
	}
	rxFD, err = d.acquireNotifyFD(rxPath)
	if err != nil {
		cleanup()
		d.clearCachedGATTPaths()
		d.scheduleAttachRetry(err.Error())
		return
	}

	var hidW *fdWatcher
	if hidFD >= 0 {
		hidW, err = startFDWatcher(hidFD, 64, d.onGATTHIDReport, func() {
			log.Printf("HID notify FD closed/errored")
			go d.onGATTFDHup(gen, "hid_fd_hup")
		})
		if err != nil {
			cleanup()
			d.scheduleAttachRetry(err.Error())
			return
		}
	}

	ctlW, err := startFDWatcher(ctlFD, 256, d.handleCTLBytes, func() {
		log.Printf("ATVV CTL FD closed/errored")
		go d.onGATTFDHup(gen, "ctl_fd_hup")
	})
	if err != nil {
		hidW.Stop(true)
		_ = unix.Close(ctlFD)
		_ = unix.Close(rxFD)
		d.scheduleAttachRetry(err.Error())
		return
	}

	rxW, err := startFDWatcher(rxFD, 1024, d.handleRXBytes, func() {
		log.Printf("ATVV RX FD closed/errored")
		go d.onGATTFDHup(gen, "rx_fd_hup")
	})
	if err != nil {
		hidW.Stop(true)
		ctlW.Stop(true)
		_ = unix.Close(rxFD)
		d.scheduleAttachRetry(err.Error())
		return
	}

	d.mu.Lock()
	if d.stopping || !d.connected || d.attachGen != gen {
		d.mu.Unlock()
		hidW.Stop(true)
		ctlW.Stop(true)
		rxW.Stop(true)
		return
	}
	d.hidWatcher = hidW
	d.ctlWatcher = ctlW
	d.rxWatcher = rxW
	d.attached = true
	d.attachRetry = 0
	d.zombieFlushes = 0
	if d.evdevExpected && d.evdevFD < 0 && d.hidWatcher == nil {
		d.evdevFallbackTimer = time.AfterFunc(1500*time.Millisecond, d.onEvdevFallbackTimeout)
	}
	if battPath != "" {
		d.battReadTimer = time.AfterFunc(1500*time.Millisecond, func() {
			d.readBatteryAsync(battPath)
		})
	}
	inputSrc := d.inputSourceLocked()
	mac, name := d.deviceMAC, d.deviceName
	d.mu.Unlock()

	// Query ATVV capabilities (v1.0, 8k+16k ADPCM, On-request model=0x00)
	d.writeTX([]byte{0x0A, 0x01, 0x00, 0x00, 0x03, 0x00})
	// Start active session in crisp 7.5ms / Latency=0 / 8000ms supervision timeout,
	// then relax to G9N9N's resilient idle profile (20ms / Latency=10 / 10s) after 12s quiet.
	d.setBLEConnProfile("voice")
	d.scheduleIdleProfileRelax(idleProfileRelaxDelay)
	d.flushState()
	log.Printf("Attached to %s (%s) input=%s", mac, name, inputSrc)
}

func (d *StandaloneDaemon) clearCachedGATTPaths() {
	d.mu.Lock()
	d.txPath, d.rxPath, d.ctlPath, d.hidPath, d.battPath = "", "", "", "", ""
	d.mu.Unlock()
}

func (d *StandaloneDaemon) onGATTFDHup(gen uint64, reason string) {
	d.mu.Lock()
	valid := !d.stopping && d.connected && d.attachGen == gen
	d.mu.Unlock()
	if valid {
		d.scheduleAttachRetry(reason)
	}
}

func (d *StandaloneDaemon) onEvdevFallbackTimeout() {
	d.mu.Lock()
	if d.stopping || !d.connected || d.evdevFD >= 0 || d.hidWatcher != nil {
		d.mu.Unlock()
		return
	}
	hidPath := d.hidPath
	gen := d.attachGen
	d.mu.Unlock()

	if d.tryAttachEvdev() || hidPath == "" {
		return
	}
	hidFD, err := d.acquireNotifyFD(hidPath)
	if err != nil {
		log.Printf("GATT HID fallback attach failed: %v", err)
		return
	}
	hidW, err := startFDWatcher(hidFD, 64, d.onGATTHIDReport, func() {
		go d.onGATTFDHup(gen, "hid_fd_hup")
	})
	if err != nil {
		_ = unix.Close(hidFD)
		return
	}
	d.mu.Lock()
	if d.stopping || !d.connected || d.evdevFD >= 0 || d.attachGen != gen {
		d.mu.Unlock()
		hidW.Stop(true)
		return
	}
	d.hidWatcher = hidW
	d.mu.Unlock()
	log.Printf("evdev not available after 1.5s; fell back to GATT HID AcquireNotify")
	d.flushState()
}

func (d *StandaloneDaemon) readBatteryAsync(battPath dbus.ObjectPath) {
	d.mu.Lock()
	ok := !d.stopping && d.connected
	d.mu.Unlock()
	if !ok {
		return
	}
	obj := d.bus.Object(bluezService, battPath)
	var raw []byte
	if err := obj.Call(gattCharIface+".ReadValue", 0, map[string]dbus.Variant{}).Store(&raw); err == nil && len(raw) > 0 {
		lvl := int(raw[0])
		d.mu.Lock()
		d.batteryLevel = &lvl
		d.mu.Unlock()
		d.flushState()
	}
}

func (d *StandaloneDaemon) scheduleAttachRetry(errMsg string) {
	d.detachGATT("")
	d.mu.Lock()
	if d.stopping || !d.connected {
		d.mu.Unlock()
		return
	}
	d.attachRetry++
	retry := d.attachRetry
	devPath := d.devicePath

	isZombie := strings.Contains(errMsg, "Not connected") ||
		strings.Contains(errMsg, "NoReply") ||
		strings.Contains(errMsg, "Notify acquired")
	if isZombie && retry >= 2 && devPath != "" {
		now := time.Now()
		if now.Sub(d.lastZombieDisconnect) > 10*time.Second {
			if now.Sub(d.lastZombieDisconnect) <= 95*time.Second {
				d.zombieFlushes++
			} else {
				d.zombieFlushes = 1
			}
			d.lastZombieDisconnect = now

			if d.zombieFlushes >= 2 && now.Sub(d.lastAdapterReset) > 90*time.Second {
				adapterPath := dbus.ObjectPath(filepath.Dir(string(devPath)))
				if strings.HasPrefix(string(adapterPath), "/org/bluez/hci") {
					d.lastAdapterReset = now
					d.zombieFlushes = 0
					d.connected = false
					d.attachRetry = 0
					d.adapterRestorePath = adapterPath
					if d.adapterRestoreTimer != nil {
						d.adapterRestoreTimer.Stop()
					}
					d.adapterRestoreTimer = time.AfterFunc(1*time.Second, func() {
						d.powerOnAdapter(adapterPath)
					})
					d.mu.Unlock()
					log.Printf("Repeated stale ATT zombie loop on %s; power-cycling adapter for 1s", adapterPath)
					_ = d.bus.Object(bluezService, adapterPath).Call(propertiesIface+".Set", 0, adapterIface, "Powered", dbus.MakeVariant(false)).Err
					d.flushState()
					return
				}
			}

			streak := d.zombieFlushes
			d.connected = false
			d.attachRetry = 0
			d.mu.Unlock()
			log.Printf("Detected stale BlueZ Connected=True with dead ATT bearer (streak=%d); flushing via Disconnect()", streak)
			_ = d.bus.Object(bluezService, devPath).Call(deviceIface+".Disconnect", 0).Err
			d.flushState()
			return
		}
	}

	delays := []time.Duration{250 * time.Millisecond, 600 * time.Millisecond, 1500 * time.Millisecond, 3 * time.Second, 5 * time.Second, 10 * time.Second}
	idx := retry - 1
	if idx >= len(delays) {
		idx = len(delays) - 1
	}
	delay := delays[idx]
	if retry <= 4 || retry%6 == 0 {
		log.Printf("GATT attach retry #%d in %v (%s)", retry, delay, errMsg)
	}
	if d.attachRetryTimer != nil {
		d.attachRetryTimer.Stop()
	}
	d.attachRetryTimer = time.AfterFunc(delay, func() {
		d.attachGATT()
	})
	d.mu.Unlock()
}

func (d *StandaloneDaemon) powerOnAdapter(adapterPath dbus.ObjectPath) {
	d.mu.Lock()
	d.adapterRestorePath = ""
	d.adapterRestoreTimer = nil
	d.mu.Unlock()
	if err := d.bus.Object(bluezService, adapterPath).Call(propertiesIface+".Set", 0, adapterIface, "Powered", dbus.MakeVariant(true)).Err; err != nil {
		log.Printf("Adapter power-on failed: %v", err)
		return
	}
	log.Printf("Powered %s back on after zombie HCI reset", adapterPath)
}

// ── D-Bus signal dispatcher ─────────────────────────────────────────────────

func (d *StandaloneDaemon) handleDBusSignal(sig *dbus.Signal) {
	d.mu.Lock()
	if d.stopping {
		d.mu.Unlock()
		return
	}
	d.mu.Unlock()

	switch sig.Name {
	case deviceIface + ".Disconnected":
		d.mu.Lock()
		match := d.devicePath == "" || sig.Path == d.devicePath
		d.mu.Unlock()
		if match {
			reason, msg := "", ""
			if len(sig.Body) >= 1 {
				reason, _ = sig.Body[0].(string)
			}
			if len(sig.Body) >= 2 {
				msg, _ = sig.Body[1].(string)
			}
			log.Printf("BlueZ Disconnected signal: reason=%s message=%s", reason, msg)
		}

	case propertiesIface + ".PropertiesChanged":
		if len(sig.Body) < 2 {
			return
		}
		iface, _ := sig.Body[0].(string)
		if iface != deviceIface {
			return
		}
		changed, ok := sig.Body[1].(map[string]dbus.Variant)
		if !ok {
			return
		}
		d.onDevicePropertiesChanged(sig.Path, changed)

	case objectManagerIface + ".InterfacesAdded":
		if len(sig.Body) < 2 {
			return
		}
		objPath, _ := sig.Body[0].(dbus.ObjectPath)
		ifaces, ok := sig.Body[1].(map[string]map[string]dbus.Variant)
		if !ok {
			return
		}
		props, hasDev := ifaces[deviceIface]
		if !hasDev {
			return
		}
		d.mu.Lock()
		already := d.devicePath != ""
		d.mu.Unlock()
		if already || !d.matchesDevice(props) {
			return
		}
		d.mu.Lock()
		d.devicePath = objPath
		d.deviceMAC = strings.ToUpper(variantString(props, "Address"))
		d.deviceName = variantString(props, "Name")
		if d.deviceName == "" {
			d.deviceName = variantString(props, "Alias")
		}
		d.connected = variantBool(props, "Connected")
		resolved := variantBool(props, "ServicesResolved")
		d.mu.Unlock()
		if d.connected && resolved {
			go d.attachGATT()
		}
	}
}

func (d *StandaloneDaemon) onDevicePropertiesChanged(path dbus.ObjectPath, changed map[string]dbus.Variant) {
	d.mu.Lock()
	devPath := d.devicePath
	d.mu.Unlock()

	if devPath == "" {
		var allProps map[string]dbus.Variant
		if err := d.bus.Object(bluezService, path).Call(propertiesIface+".GetAll", 0, deviceIface).Store(&allProps); err != nil {
			return
		}
		if !d.matchesDevice(allProps) {
			return
		}
		d.mu.Lock()
		d.devicePath = path
		d.deviceMAC = strings.ToUpper(variantString(allProps, "Address"))
		d.deviceName = variantString(allProps, "Name")
		if d.deviceName == "" {
			d.deviceName = variantString(allProps, "Alias")
		}
		devPath = path
		d.mu.Unlock()
	}
	if path != devPath {
		return
	}

	if connVar, hasConn := changed["Connected"]; hasConn {
		nowConn, _ := connVar.Value().(bool)
		d.mu.Lock()
		wasConn := d.connected
		if !nowConn && wasConn {
			d.connected = false
			mac := d.deviceMAC
			d.mu.Unlock()
			d.releaseActiveBLELock()
			d.detachGATT("ble_disconnected")
			d.closeEvdev()
			d.keys.Reset()
			d.flushState()
			log.Printf("Remote %s disconnected (sleep/out of range)", mac)
			return
		}
		if nowConn {
			d.connected = true
			d.attachRetry = 0
			if d.autoConnectTimer != nil {
				d.autoConnectTimer.Stop()
				d.autoConnectTimer = nil
			}
			d.mu.Unlock()
			d.acquireActiveBLELock(true)
			d.tryAttachEvdev()
			var resolvedVar dbus.Variant
			if err := d.bus.Object(bluezService, path).Call(propertiesIface+".Get", 0, deviceIface, "ServicesResolved").Store(&resolvedVar); err == nil {
				if resolved, _ := resolvedVar.Value().(bool); resolved {
					go d.attachGATT()
				}
			}
		} else {
			d.mu.Unlock()
		}
	}

	if resVar, hasRes := changed["ServicesResolved"]; hasRes {
		resolved, _ := resVar.Value().(bool)
		d.mu.Lock()
		shouldAttach := resolved && d.connected && !d.attached
		d.mu.Unlock()
		if shouldAttach {
			go d.attachGATT()
		}
	}

	// Delayed self-healing auto-connect: wait 1.5s so Linux kernel's own passive LE
	// auto-connect completes first without colliding (avoids le-connection-abort-by-local).
	// Only call Device1.Connect() if BlueZ is still disconnected after 1.5s.
	if _, hasRSSI := changed["RSSI"]; hasRSSI {
		d.mu.Lock()
		if !d.stopping && !d.connected && d.autoConnectTimer == nil && time.Since(d.lastAutoConnect) >= 6*time.Second {
			d.autoConnectTimer = time.AfterFunc(1500*time.Millisecond, func() {
				d.mu.Lock()
				d.autoConnectTimer = nil
				stillNeed := !d.stopping && !d.connected && time.Since(d.lastAutoConnect) >= 6*time.Second
				if stillNeed {
					d.lastAutoConnect = time.Now()
				}
				d.mu.Unlock()
				if stillNeed {
					d.tryAutoConnect(path)
				}
			})
		}
		d.mu.Unlock()
	}
}

func (d *StandaloneDaemon) tryAutoConnect(path dbus.ObjectPath) {
	log.Printf("Detected advertising RSSI while disconnected; initiating BlueZ Connect() self-heal")
	if err := d.bus.Object(bluezService, path).Call(deviceIface+".Connect", 0).Err; err != nil {
		log.Printf("Auto-connect note: %v", err)
	}
}

// ── ATVV v1.0 Smart Toggle Voice State Machine ──────────────────────────────

func (d *StandaloneDaemon) voiceRoutingTargets() (string, string) {
	rcfg := d.cfgCache.GetRemoteConfig()
	return strings.TrimSpace(rcfg.ChannelID), strings.TrimSpace(rcfg.TargetID)
}

func (d *StandaloneDaemon) cancelVoiceTimersLocked() {
	stopTimer := func(t **time.Timer) {
		if *t != nil {
			(*t).Stop()
			*t = nil
		}
	}
	stopTimer(&d.voiceOpenTimer)
	stopTimer(&d.voiceReopenTimer)
	stopTimer(&d.voiceHoldTimer)
	stopTimer(&d.voiceMaxTimer)
	stopTimer(&d.voiceFinishTimer)
	if d.voiceExtendStop != nil {
		close(d.voiceExtendStop)
		d.voiceExtendStop = nil
	}
	if d.voiceWatchdogStop != nil {
		close(d.voiceWatchdogStop)
		d.voiceWatchdogStop = nil
	}
}

func (d *StandaloneDaemon) resetVoiceBuffersLocked() {
	d.voiceDecoder.Reset(0, 0)
	d.voiceSamples = d.voiceSamples[:0]
	d.voiceRxFrames = 0
	d.voiceRxFrameByte = 0
	d.voiceSyncCount = 0
	d.voiceSyncExact = 0
	d.voiceSyncResyncs = 0
	clear(d.voicePendingSync)
	d.voiceAutoReopens = 0
	d.voiceMicOpened = false
	d.voiceOpenRetries = 0
	d.voiceStreamID = 0
	d.voiceLastRxAt = time.Time{}
	d.voiceSawSpeech = false
	d.voiceLastSpeech = time.Time{}
}

func (d *StandaloneDaemon) startVoiceSession(trigger string) {
	d.mu.Lock()
	d.voiceSessionGen++
	gen := d.voiceSessionGen
	d.cancelVoiceTimersLocked()
	d.resetVoiceBuffersLocked()
	d.voiceDownAt = time.Now()
	d.lastVoiceAtMs = d.voiceDownAt.UnixMilli()
	d.voiceState = "pressed_starting"
	d.voiceModeLabel = "ptt"
	d.voiceHoldTimer = time.AfterFunc(time.Duration(d.opts.HoldThresholdMs)*time.Millisecond, func() {
		d.onVoiceHoldThreshold(gen)
	})
	if d.idleProfileTimer != nil {
		d.idleProfileTimer.Stop()
		d.idleProfileTimer = nil
	}
	alreadyVoiceProfile := d.lecupVoiceApplied
	d.mu.Unlock()

	d.acquireVoiceBLELock()
	ch, tgt := d.voiceRoutingTargets()
	d.voiceIPC.NotifyPhaseAsync("listening", ch, tgt)
	d.flushState()

	openDelay := 40 * time.Millisecond
	if !alreadyVoiceProfile {
		if d.setBLEConnProfile("voice") {
			openDelay = 180 * time.Millisecond
		}
	}

	d.mu.Lock()
	if d.voiceSessionGen == gen {
		d.voiceOpenTimer = time.AfterFunc(openDelay, func() {
			d.sendMicOpen(gen)
		})
	}
	d.mu.Unlock()
	log.Printf("Voice start trigger=%s openDelay=%v", trigger, openDelay)
}

func (d *StandaloneDaemon) sendMicOpen(gen uint64) {
	d.mu.Lock()
	if d.voiceSessionGen != gen || (d.voiceState != "pressed_starting" && d.voiceState != "ptt_holding" && d.voiceState != "hands_free") {
		d.mu.Unlock()
		return
	}
	if !d.attached || d.txPath == "" {
		if d.voiceOpenRetries < 6 {
			d.voiceOpenRetries++
			d.voiceOpenTimer = time.AfterFunc(150*time.Millisecond, func() {
				d.sendMicOpen(gen)
			})
		}
		d.mu.Unlock()
		return
	}
	if d.voiceMicOpened {
		d.mu.Unlock()
		return
	}
	d.voiceMicOpened = true
	d.mu.Unlock()
	d.writeTX([]byte{0x0C, 0x00})
}

func (d *StandaloneDaemon) onVoiceKeyDown() {
	d.mu.Lock()
	state := d.voiceState
	sinceDown := time.Since(d.voiceDownAt)
	gen := d.voiceSessionGen
	d.mu.Unlock()

	switch state {
	case "idle":
		d.startVoiceSession("hid")
	case "pressed_starting":
		return
	case "hands_free":
		if sinceDown < 350*time.Millisecond {
			return
		}
		d.mu.Lock()
		if d.voiceSessionGen != gen || d.voiceState != "hands_free" {
			d.mu.Unlock()
			return
		}
		d.cancelVoiceTimersLocked()
		d.voiceState = "stopping_wait_release"
		d.voiceFinishTimer = time.AfterFunc(80*time.Millisecond, func() {
			d.finishVoice(gen, true)
		})
		d.mu.Unlock()
	case "ptt_holding":
		if sinceDown >= 450*time.Millisecond {
			log.Printf("Fresh voice press while in ptt_holding (missed release); resetting")
			d.cancelVoice("missed_release_repress")
			d.startVoiceSession("hid")
		}
	default:
		log.Printf("Voice key down ignored in state=%s", state)
	}
}

func (d *StandaloneDaemon) onVoiceKeyUp() {
	d.mu.Lock()
	gen := d.voiceSessionGen
	switch d.voiceState {
	case "pressed_starting":
		if d.voiceHoldTimer != nil {
			d.voiceHoldTimer.Stop()
			d.voiceHoldTimer = nil
		}
		heldMs := time.Since(d.voiceDownAt).Milliseconds()
		d.voiceState = "hands_free"
		d.voiceModeLabel = "hands_free"
		d.voiceHandsfreeAt = time.Now()
		d.armActiveVoiceTimersLocked(gen, time.Duration(d.opts.MaxHandsfreeMs)*time.Millisecond)
		d.mu.Unlock()
		log.Printf("voice mode=hands_free heldMs=%d", heldMs)
		d.flushState()
	case "ptt_holding":
		d.cancelVoiceTimersLocked()
		d.voiceState = "finishing"
		d.voiceFinishTimer = time.AfterFunc(70*time.Millisecond, func() {
			d.finishVoice(gen, false)
		})
		d.mu.Unlock()
	case "stopping_wait_release":
		if d.voiceFinishTimer == nil {
			d.voiceState = "idle"
			d.mu.Unlock()
			d.flushState()
			return
		}
		d.mu.Unlock()
	default:
		d.mu.Unlock()
	}
}

func (d *StandaloneDaemon) onVoiceHoldThreshold(gen uint64) {
	d.mu.Lock()
	if d.voiceSessionGen != gen || d.voiceState != "pressed_starting" {
		d.mu.Unlock()
		return
	}
	if d.keys.IsPressed("voice") {
		d.voiceState = "ptt_holding"
		d.voiceModeLabel = "ptt"
		d.armActiveVoiceTimersLocked(gen, time.Duration(d.opts.MaxPTTMs)*time.Millisecond)
		d.mu.Unlock()
		log.Printf("voice mode=ptt heldMs=%d", d.opts.HoldThresholdMs)
		d.flushState()
	} else {
		d.voiceState = "hands_free"
		d.voiceModeLabel = "hands_free"
		d.voiceHandsfreeAt = time.Now()
		d.armActiveVoiceTimersLocked(gen, time.Duration(d.opts.MaxHandsfreeMs)*time.Millisecond)
		d.mu.Unlock()
		log.Printf("voice mode=hands_free heldMs=0")
		d.flushState()
	}
}

func (d *StandaloneDaemon) armActiveVoiceTimersLocked(gen uint64, maxDur time.Duration) {
	if d.voiceExtendStop != nil {
		close(d.voiceExtendStop)
	}
	extStop := make(chan struct{})
	d.voiceExtendStop = extStop
	go func() {
		tk := time.NewTicker(8 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-extStop:
				return
			case <-tk.C:
				d.mu.Lock()
				if d.voiceSessionGen != gen || (d.voiceState != "hands_free" && d.voiceState != "ptt_holding") {
					d.mu.Unlock()
					return
				}
				sid := d.voiceStreamID
				d.mu.Unlock()
				d.acquireVoiceBLELock()
				d.writeTX([]byte{0x0E, sid})
			}
		}
	}()

	if d.voiceMaxTimer != nil {
		d.voiceMaxTimer.Stop()
	}
	d.voiceMaxTimer = time.AfterFunc(maxDur, func() {
		log.Printf("Voice recording reached max safety duration; finishing")
		d.finishVoice(gen, false)
	})

	if d.voiceWatchdogStop != nil {
		close(d.voiceWatchdogStop)
	}
	wdStop := make(chan struct{})
	d.voiceWatchdogStop = wdStop
	go func() {
		tk := time.NewTicker(250 * time.Millisecond)
		defer tk.Stop()
		for {
			select {
			case <-wdStop:
				return
			case <-tk.C:
				d.checkVoiceWatchdog(gen)
			}
		}
	}()
}

func (d *StandaloneDaemon) checkVoiceWatchdog(gen uint64) {
	d.mu.Lock()
	if d.voiceSessionGen != gen || (d.voiceState != "ptt_holding" && d.voiceState != "hands_free") {
		d.mu.Unlock()
		return
	}
	now := time.Now()
	if d.voiceRxFrames > 0 && !d.voiceLastRxAt.IsZero() && now.Sub(d.voiceLastRxAt) >= 1500*time.Millisecond {
		state := d.voiceState
		d.mu.Unlock()
		log.Printf("Voice RX stalled >=1.5s in state=%s; auto-finishing", state)
		d.keys.ClearPressed("voice")
		d.finishVoice(gen, false)
		return
	}
	if d.voiceState == "ptt_holding" {
		elapsed := now.Sub(d.voiceDownAt)
		if elapsed >= 3*time.Second && d.voiceSawSpeech && now.Sub(d.voiceLastSpeech) >= 2500*time.Millisecond {
			d.mu.Unlock()
			log.Printf("PTT post-speech silence >=2.5s (missed release guard); auto-finishing")
			d.keys.ClearPressed("voice")
			d.finishVoice(gen, false)
			return
		}
		if elapsed >= 5*time.Second && !d.voiceSawSpeech {
			d.mu.Unlock()
			log.Printf("PTT 5s silence timeout (missed release guard); cancelling")
			d.keys.ClearPressed("voice")
			d.cancelVoice("ptt_silence_timeout")
			return
		}
	}
	d.mu.Unlock()
}

func (d *StandaloneDaemon) finishVoice(gen uint64, waitRelease bool) {
	d.mu.Lock()
	if d.voiceSessionGen != gen || d.voiceState == "idle" {
		d.mu.Unlock()
		return
	}
	d.cancelVoiceTimersLocked()
	sid := d.voiceStreamID
	samples := append([]int16(nil), d.voiceSamples...)
	sampleRate := d.sampleRate
	if sampleRate < 8000 {
		sampleRate = 16000
	}
	durationMs := len(samples) * 1000 / sampleRate
	mode := d.voiceModeLabel
	frames := d.voiceRxFrames
	syncCount := d.voiceSyncCount
	syncExact := d.voiceSyncExact
	syncResyncs := d.voiceSyncResyncs

	d.resetVoiceBuffersLocked()
	if waitRelease && d.keys.IsPressed("voice") {
		d.voiceState = "stopping_wait_release"
	} else {
		d.voiceState = "idle"
	}
	d.mu.Unlock()

	d.writeTX([]byte{0x0D, sid})
	d.releaseVoiceBLELock()
	d.scheduleIdleProfileRelax(idleProfileRelaxDelay)

	ch, tgt := d.voiceRoutingTargets()
	if len(samples) > 0 && durationMs >= 180 {
		d.voiceIPC.SubmitUtteranceAsync(VoiceUtterancePayload{
			PCMBytes:    SamplesToPCM16LE(samples),
			SampleRate:  sampleRate,
			DurationMs:  durationMs,
			Mode:        mode,
			Frames:      frames,
			SyncCount:   syncCount,
			SyncExact:   syncExact,
			SyncResyncs: syncResyncs,
			ChannelID:   ch,
			TargetID:    tgt,
		})
		log.Printf("Voice end mode=%s dur=%dms frames=%d sync=%d (exact=%d resync=%d)",
			mode, durationMs, frames, syncCount, syncExact, syncResyncs)
	} else {
		d.voiceIPC.NotifyPhaseAsync("idle", ch, tgt)
		log.Printf("Voice cancelled (too short/empty): dur=%dms frames=%d", durationMs, frames)
	}
	d.flushState()
}

func (d *StandaloneDaemon) cancelVoice(reason string) {
	d.mu.Lock()
	if d.voiceState == "idle" {
		d.mu.Unlock()
		return
	}
	d.voiceSessionGen++
	d.cancelVoiceTimersLocked()
	sid := d.voiceStreamID
	d.resetVoiceBuffersLocked()
	d.voiceState = "idle"
	d.mu.Unlock()

	d.writeTX([]byte{0x0D, sid})
	d.releaseVoiceBLELock()
	d.scheduleIdleProfileRelax(idleProfileRelaxDelay)
	ch, tgt := d.voiceRoutingTargets()
	d.voiceIPC.NotifyPhaseAsync("idle", ch, tgt)
	d.flushState()
	log.Printf("Voice cancelled: %s", reason)
}

func (d *StandaloneDaemon) finalizeVoiceOnDisconnect(reason string) {
	d.mu.Lock()
	if d.voiceState == "idle" {
		d.mu.Unlock()
		return
	}
	d.voiceSessionGen++
	d.cancelVoiceTimersLocked()
	samples := append([]int16(nil), d.voiceSamples...)
	sampleRate := d.sampleRate
	if sampleRate < 8000 {
		sampleRate = 16000
	}
	durationMs := len(samples) * 1000 / sampleRate
	mode := d.voiceModeLabel
	frames := d.voiceRxFrames
	syncCount := d.voiceSyncCount
	syncExact := d.voiceSyncExact
	syncResyncs := d.voiceSyncResyncs
	d.resetVoiceBuffersLocked()
	d.voiceState = "idle"
	d.mu.Unlock()

	d.releaseVoiceBLELock()
	ch, tgt := d.voiceRoutingTargets()
	if len(samples) > 0 && durationMs >= 300 {
		d.voiceIPC.SubmitUtteranceAsync(VoiceUtterancePayload{
			PCMBytes:    SamplesToPCM16LE(samples),
			SampleRate:  sampleRate,
			DurationMs:  durationMs,
			Mode:        mode,
			Frames:      frames,
			SyncCount:   syncCount,
			SyncExact:   syncExact,
			SyncResyncs: syncResyncs,
			ChannelID:   ch,
			TargetID:    tgt,
		})
		log.Printf("Voice finalized on disconnect (%s) dur=%dms frames=%d", reason, durationMs, frames)
	} else {
		d.voiceIPC.NotifyPhaseAsync("idle", ch, tgt)
	}
	d.flushState()
}

func (d *StandaloneDaemon) handleCTLBytes(data []byte) {
	if len(data) == 0 {
		return
	}
	op := data[0]
	switch {
	case op == 0x0B && len(data) >= 7:
		verMaj, verMin := data[1], data[2]
		codecs := data[3]
		rate := 8000
		if verMaj >= 1 && (codecs&0x02 != 0 || codecs == 0) {
			rate = 16000
		} else if codecs&0x02 != 0 {
			rate = 16000
		}
		frameLen := int(binary.BigEndian.Uint16(data[5:7]))
		if frameLen <= 0 {
			frameLen = 240
		}
		d.mu.Lock()
		d.atvvVersion = fmt.Sprintf("%d.%d", verMaj, verMin)
		d.sampleRate = rate
		d.bytesPerFrame = frameLen
		d.mu.Unlock()
		d.flushState()
		log.Printf("ATVV CAPS_RESP v%d.%d codecs=0x%02x rate=%d frame=%d", verMaj, verMin, codecs, rate, frameLen)

	case op == 0x08:
		d.mu.Lock()
		state := d.voiceState
		sinceDown := time.Since(d.voiceDownAt)
		gen := d.voiceSessionGen
		needOpen := !d.voiceMicOpened && d.voiceOpenTimer == nil
		if needOpen && state != "idle" {
			d.voiceMicOpened = true
		}
		d.mu.Unlock()

		switch {
		case state == "idle":
			d.startVoiceSession("ctl")
		case state == "hands_free" && sinceDown >= 450*time.Millisecond:
			d.mu.Lock()
			if d.voiceSessionGen == gen && d.voiceState == "hands_free" {
				d.cancelVoiceTimersLocked()
				d.voiceState = "stopping_wait_release"
				d.voiceFinishTimer = time.AfterFunc(80*time.Millisecond, func() {
					d.finishVoice(gen, true)
				})
			}
			d.mu.Unlock()
		case state == "ptt_holding" && sinceDown >= 450*time.Millisecond:
			log.Printf("Fresh START_SEARCH while in ptt_holding (missed release); resetting")
			d.keys.ClearPressed("voice")
			d.cancelVoice("missed_release_repress")
			d.startVoiceSession("ctl")
		case needOpen:
			d.writeTX([]byte{0x0C, 0x00})
		}

	case op == 0x04:
		var sid byte
		if len(data) >= 4 {
			sid = data[3]
		}
		d.mu.Lock()
		if len(data) >= 3 {
			if data[2] == 0x01 {
				d.sampleRate = 8000
			} else if data[2] == 0x02 || data[2] == 0x03 {
				d.sampleRate = 16000
			}
		}
		d.voiceStreamID = sid
		autonomousStart := d.voiceState == "idle"
		var gen uint64
		needLecup := false
		if autonomousStart {
			d.voiceSessionGen++
			gen = d.voiceSessionGen
			d.cancelVoiceTimersLocked()
			d.resetVoiceBuffersLocked()
			d.voiceStreamID = sid
			d.voiceMicOpened = true
			d.voiceDownAt = time.Now()
			d.lastVoiceAtMs = d.voiceDownAt.UnixMilli()
			d.voiceState = "ptt_holding"
			d.voiceModeLabel = "ptt"
			needLecup = !d.lecupVoiceApplied
			d.armActiveVoiceTimersLocked(gen, time.Duration(d.opts.MaxPTTMs)*time.Millisecond)
		}
		rate := d.sampleRate
		state := d.voiceState
		d.mu.Unlock()

		if autonomousStart {
			d.acquireVoiceBLELock()
			if needLecup {
				d.setBLEConnProfile("voice")
			}
			ch, tgt := d.voiceRoutingTargets()
			d.voiceIPC.NotifyPhaseAsync("listening", ch, tgt)
			d.flushState()
		}
		log.Printf("ATVV AUDIO_START raw=%x rate=%d sid=%d state=%s", data, rate, sid, state)

	case op == 0x0A && len(data) >= 7:
		syncFrame := int(binary.BigEndian.Uint16(data[2:4]))
		syncPred := int(int16(binary.BigEndian.Uint16(data[4:6])))
		syncIdx := int(data[6])
		if syncIdx > 88 {
			syncIdx = 88
		}
		d.mu.Lock()
		d.voiceSyncCount++
		switch {
		case syncFrame == d.voiceRxFrames:
			if d.voiceDecoder.Pred == syncPred && d.voiceDecoder.StepIndex == syncIdx {
				d.voiceSyncExact++
			} else {
				d.voiceSyncResyncs++
				d.voiceDecoder.Reset(syncPred, syncIdx)
			}
		case syncFrame > d.voiceRxFrames:
			if syncFrame-d.voiceRxFrames <= 2 {
				d.voicePendingSync[syncFrame] = syncState{pred: syncPred, stepIdx: syncIdx}
			} else {
				d.voiceSyncResyncs++
				d.voiceRxFrames = syncFrame
				d.voiceDecoder.Reset(syncPred, syncIdx)
			}
		}
		d.mu.Unlock()

	case op == 0x00:
		d.mu.Lock()
		state := d.voiceState
		gen := d.voiceSessionGen
		sinceHF := time.Since(d.voiceHandsfreeAt)
		reopen := state == "hands_free" && sinceHF < 800*time.Millisecond && d.voiceAutoReopens < 1
		if reopen {
			d.voiceAutoReopens++
			d.voiceDecoder.Reset(0, 0)
			d.voiceRxFrames = 0
			d.voiceRxFrameByte = 0
			clear(d.voicePendingSync)
			if d.voiceReopenTimer != nil {
				d.voiceReopenTimer.Stop()
			}
			d.voiceReopenTimer = time.AfterFunc(150*time.Millisecond, func() {
				d.mu.Lock()
				ok := d.voiceSessionGen == gen && d.voiceState == "hands_free" && d.connected
				d.mu.Unlock()
				if ok {
					d.writeTX([]byte{0x0C, 0x00})
				}
			})
		}
		d.mu.Unlock()
		log.Printf("ATVV AUDIO_STOP raw=%x state=%s", data, state)
		if !reopen && (state == "hands_free" || state == "ptt_holding" || state == "pressed_starting") {
			d.finishVoice(gen, false)
		}

	default:
		log.Printf("ATVV CTL other: %x", data)
	}
}

func (d *StandaloneDaemon) handleRXBytes(data []byte) {
	if len(data) == 0 {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.voiceState == "idle" {
		return
	}
	now := time.Now()
	d.voiceLastRxAt = now

	if len(data) == 134 && strings.HasPrefix(d.atvvVersion, "0.") {
		pred := int(int16(binary.BigEndian.Uint16(data[3:5])))
		idx := int(data[5])
		d.voiceDecoder.Reset(pred, idx)
		decoded := d.voiceDecoder.DecodeBytes(data[6:])
		d.voiceSamples = append(d.voiceSamples, decoded...)
		d.voiceRxFrames++
		return
	}

	if d.voiceRxFrameByte == 0 {
		if pend, ok := d.voicePendingSync[d.voiceRxFrames]; ok {
			delete(d.voicePendingSync, d.voiceRxFrames)
			if d.voiceDecoder.Pred == pend.pred && d.voiceDecoder.StepIndex == pend.stepIdx {
				d.voiceSyncExact++
			} else {
				d.voiceSyncResyncs++
				d.voiceDecoder.Reset(pend.pred, pend.stepIdx)
			}
		}
	}

	decoded := d.voiceDecoder.DecodeBytes(data)
	d.voiceSamples = append(d.voiceSamples, decoded...)
	if len(decoded) > 0 {
		var absSum int64
		for _, s := range decoded {
			if s < 0 {
				absSum -= int64(s)
			} else {
				absSum += int64(s)
			}
		}
		if float64(absSum)/float64(len(decoded)) >= 260.0 {
			d.voiceSawSpeech = true
			d.voiceLastSpeech = now
		}
	}
	frameLen := d.bytesPerFrame
	if frameLen < 20 {
		frameLen = 240
	}
	d.voiceRxFrameByte += len(data)
	for d.voiceRxFrameByte >= frameLen {
		d.voiceRxFrameByte -= frameLen
		d.voiceRxFrames++
	}
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

func (d *StandaloneDaemon) Stop() {
	d.stopOnce.Do(func() {
		d.mu.Lock()
		d.stopping = true
		restorePath := d.adapterRestorePath
		if d.adapterRestoreTimer != nil {
			d.adapterRestoreTimer.Stop()
			d.adapterRestoreTimer = nil
		}
		if d.autoConnectTimer != nil {
			d.autoConnectTimer.Stop()
			d.autoConnectTimer = nil
		}
		if d.idleProfileTimer != nil {
			d.idleProfileTimer.Stop()
			d.idleProfileTimer = nil
		}
		voiceActive := d.voiceState != "idle"
		sid := d.voiceStreamID
		d.cancelVoiceTimersLocked()
		inw := d.inotifyWatcher
		d.inotifyWatcher = nil
		d.mu.Unlock()

		if restorePath != "" && d.bus != nil {
			d.powerOnAdapter(restorePath)
		}
		if voiceActive {
			d.writeTX([]byte{0x0D, sid})
		}
		d.releaseVoiceBLELock()
		d.releaseActiveBLELock()
		d.detachGATT("shutdown")
		d.closeEvdev()
		inw.Stop(true)
		d.keys.Reset()
		d.tvClient.Close()
		d.flushState()
		if d.bus != nil {
			_ = d.bus.Close()
		}
		d.releaseDaemonLock()
		close(d.stopCh)
	})
}

func (d *StandaloneDaemon) Run() error {
	if err := d.acquireDaemonLock(); err != nil {
		return err
	}
	defer d.releaseDaemonLock()

	bus, err := dbus.ConnectSystemBus()
	if err != nil {
		return fmt.Errorf("connect system D-Bus: %w", err)
	}
	d.bus = bus

	if err := bus.AddMatchSignal(dbus.WithMatchInterface(propertiesIface), dbus.WithMatchMember("PropertiesChanged")); err != nil {
		return err
	}
	if err := bus.AddMatchSignal(dbus.WithMatchInterface(objectManagerIface), dbus.WithMatchMember("InterfacesAdded")); err != nil {
		return err
	}
	if err := bus.AddMatchSignal(dbus.WithMatchInterface(deviceIface), dbus.WithMatchMember("Disconnected")); err != nil {
		return err
	}

	sigCh := make(chan *dbus.Signal, 64)
	bus.Signal(sigCh)

	if d.opts.InputMode == "evdev" {
		d.setupInotify()
	}

	if path, props := d.locateDevice(); path != "" {
		d.mu.Lock()
		d.devicePath = path
		d.deviceMAC = strings.ToUpper(variantString(props, "Address"))
		d.deviceName = variantString(props, "Name")
		if d.deviceName == "" {
			d.deviceName = variantString(props, "Alias")
		}
		d.connected = variantBool(props, "Connected")
		resolved := variantBool(props, "ServicesResolved")
		d.mu.Unlock()
		if d.connected && resolved {
			d.attachGATT()
		}
	} else {
		log.Printf("No paired Chromecast Remote found yet; waiting for BlueZ device...")
	}

	d.flushState()
	d.mu.Lock()
	mac, inputSrc := d.deviceMAC, d.inputSourceLocked()
	d.mu.Unlock()
	if mac == "" {
		mac = "auto"
	}
	log.Printf("Ready (runtime=go pid=%d home=%s mac=%s input=%s okLongPressMs=%d maxRepeatTicks=%d)",
		os.Getpid(), d.fridayHome, mac, inputSrc, d.opts.OKLongPressMs, d.opts.MaxRepeatTicks)

	osSig := make(chan os.Signal, 2)
	signal.Notify(osSig, syscall.SIGTERM, syscall.SIGINT)

	// Periodically refresh ble-active.lock mtime while remote is connected so laifen stays yielded
	lockKeepalive := time.NewTicker(60 * time.Second)
	defer lockKeepalive.Stop()

	for {
		select {
		case <-lockKeepalive.C:
			d.mu.Lock()
			conn := d.connected && !d.stopping
			d.mu.Unlock()
			if conn {
				d.acquireActiveBLELock(false)
			}
		case <-osSig:
			log.Printf("Shutting down on signal")
			d.Stop()
			return nil
		case <-d.stopCh:
			return nil
		case sig, ok := <-sigCh:
			if !ok {
				return nil
			}
			d.handleDBusSignal(sig)
		}
	}
}
