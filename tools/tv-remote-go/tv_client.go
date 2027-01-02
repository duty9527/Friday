package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type NavQueueItem struct {
	Key       string
	Action    string // "press" | "repeat" | "long_press"
	LongPress bool
}

// NavKeyQueue never drops manual presses, caps held repeats at 1 to stop cleanly on release,
// and coalesces consecutive same-direction or same-volume taps into a single batch request.
type NavKeyQueue struct {
	items []NavQueueItem
}

const (
	maxManualQueueCap = 32
	maxCoalesceCount  = 8
)

func (q *NavKeyQueue) Len() int { return len(q.items) }

func (q *NavKeyQueue) Clear() { q.items = q.items[:0] }

func (q *NavKeyQueue) Enqueue(key, action string, longPress bool) bool {
	if action == "repeat" {
		for _, it := range q.items {
			if it.Action == "repeat" && it.Key == key {
				return false
			}
		}
		if len(q.items) >= 4 {
			return false
		}
		q.items = append(q.items, NavQueueItem{Key: key, Action: "repeat", LongPress: false})
		return true
	}

	if len(q.items) >= maxManualQueueCap {
		evicted := false
		for i, it := range q.items {
			if it.Action == "repeat" {
				q.items = append(q.items[:i], q.items[i+1:]...)
				evicted = true
				break
			}
		}
		if !evicted {
			q.items = q.items[1:]
		}
	}
	q.items = append(q.items, NavQueueItem{Key: key, Action: action, LongPress: longPress})
	return true
}

func (q *NavKeyQueue) PopBatch() (key string, action string, count int, longPress bool, ok bool) {
	if len(q.items) == 0 {
		return "", "", 0, false, false
	}
	first := q.items[0]
	q.items = q.items[1:]
	count = 1
	if !first.LongPress && (isDirectionalKey(first.Key) || isVolumeKey(first.Key)) {
		for len(q.items) > 0 && count < maxCoalesceCount && q.items[0].Key == first.Key && !q.items[0].LongPress {
			q.items = q.items[1:]
			count++
		}
	}
	return first.Key, first.Action, count, first.LongPress, true
}

type TVFastClient struct {
	cfgCache   *ConfigCache
	repoRoot   string
	httpClient *http.Client
	irSender   func(keyName string) bool

	mu       sync.Mutex
	cond     *sync.Cond
	navQueue NavKeyQueue
	stopped  bool
	wg       sync.WaitGroup

	muteMu         sync.Mutex
	muteInFlight   bool
	lastMuteAt     time.Time
	powerMu        sync.Mutex
	powerInFlight  bool
	lastPowerAt    time.Time
	appMu          sync.Mutex
	lastAppAt      time.Time
	bootMu         sync.Mutex
	lastHelperBoot time.Time

	lastRTTMs atomic.Int64
}

func NewTVFastClient(cfgCache *ConfigCache, repoRoot string, customHTTP *http.Client, customIR func(string) bool) *TVFastClient {
	client := customHTTP
	if client == nil {
		dialer := &net.Dialer{
			Timeout:   1500 * time.Millisecond,
			KeepAlive: 15 * time.Second,
		}
		transport := &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				conn, err := dialer.DialContext(ctx, network, addr)
				if err == nil {
					if tc, ok := conn.(*net.TCPConn); ok {
						_ = tc.SetNoDelay(true)
					}
				}
				return conn, err
			},
			MaxIdleConns:        8,
			MaxIdleConnsPerHost: 4,
			IdleConnTimeout:     30 * time.Second,
			DisableCompression:  true,
		}
		client = &http.Client{
			Transport: transport,
			Timeout:   2500 * time.Millisecond,
		}
	}
	c := &TVFastClient{
		cfgCache:   cfgCache,
		repoRoot:   repoRoot,
		httpClient: client,
		irSender:   customIR,
	}
	c.lastRTTMs.Store(-1)
	c.cond = sync.NewCond(&c.mu)
	c.wg.Add(1)
	go c.workerLoop()
	return c
}

func (c *TVFastClient) LastRTTMs() *int64 {
	v := c.lastRTTMs.Load()
	if v < 0 {
		return nil
	}
	return &v
}

func (c *TVFastClient) Close() {
	c.mu.Lock()
	c.stopped = true
	c.navQueue.Clear()
	c.cond.Broadcast()
	c.mu.Unlock()
	c.wg.Wait()
	c.httpClient.CloseIdleConnections()
}

func (c *TVFastClient) DispatchKey(key, action string) {
	k := strings.ToLower(strings.TrimSpace(key))
	rcfg := c.cfgCache.GetRemoteConfig()
	if k == "input" {
		if mapped := strings.ToLower(strings.TrimSpace(rcfg.InputKey)); mapped != "" {
			k = mapped
		} else {
			k = "menu"
		}
	}

	if isFastNavKey(k) {
		longPress := k == "ok" && action == "long_press"
		c.mu.Lock()
		if !c.stopped && c.navQueue.Enqueue(k, action, longPress) {
			c.cond.Signal()
		}
		c.mu.Unlock()
		return
	}

	switch k {
	case "mute":
		c.muteMu.Lock()
		if c.muteInFlight || time.Since(c.lastMuteAt) < 350*time.Millisecond {
			c.muteMu.Unlock()
			return
		}
		c.muteInFlight = true
		c.lastMuteAt = time.Now()
		c.muteMu.Unlock()
		go c.runToggleMute()

	case "youtube":
		app := strings.TrimSpace(rcfg.YouTubeApp)
		if app == "" {
			app = "bilibili"
		}
		c.scheduleLaunchApp(app, "youtube")

	case "netflix":
		app := strings.TrimSpace(rcfg.NetflixApp)
		if app == "" {
			app = "影视仓"
		}
		c.scheduleLaunchApp(app, "netflix")

	case "power":
		c.powerMu.Lock()
		if c.powerInFlight || time.Since(c.lastPowerAt) < 1500*time.Millisecond {
			c.powerMu.Unlock()
			return
		}
		c.powerInFlight = true
		c.lastPowerAt = time.Now()
		c.powerMu.Unlock()
		go c.runTogglePower()
	}
}

func (c *TVFastClient) scheduleLaunchApp(app, sourceKey string) {
	c.appMu.Lock()
	if time.Since(c.lastAppAt) < 500*time.Millisecond {
		c.appMu.Unlock()
		return
	}
	c.lastAppAt = time.Now()
	c.appMu.Unlock()
	go c.runLaunchApp(app, sourceKey)
}

func (c *TVFastClient) requestJSON(ctx context.Context, method, path string, body any) (map[string]any, error) {
	cfg := c.cfgCache.GetTVConfig()
	host := strings.TrimSpace(cfg.TVHost)
	if host == "" {
		return nil, fmt.Errorf("tvHost not configured in mcp/tv/config.json")
	}
	url := fmt.Sprintf("http://%s:%d%s", host, cfg.AgentPort, path)

	var rawBody []byte
	if body != nil {
		var err error
		rawBody, err = json.Marshal(body)
		if err != nil {
			return nil, err
		}
	}

	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		var rdr io.Reader
		if rawBody != nil {
			rdr = bytes.NewReader(rawBody)
		}
		req, err := http.NewRequestWithContext(ctx, method, url, rdr)
		if err != nil {
			return nil, err
		}
		if cfg.TVToken != "" {
			req.Header.Set("X-TV-Token", cfg.TVToken)
		}
		if rawBody != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			if attempt == 0 && ctx.Err() == nil {
				continue // transparent retry on stale keep-alive EOF/reset
			}
			return nil, err
		}
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
		_ = resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			if attempt == 0 && ctx.Err() == nil {
				continue
			}
			return nil, readErr
		}
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("TV HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBytes)))
		}
		out := map[string]any{"ok": true}
		if len(respBytes) > 0 {
			_ = json.Unmarshal(respBytes, &out)
		}
		return out, nil
	}
	return nil, lastErr
}

func (c *TVFastClient) workerLoop() {
	defer c.wg.Done()
	for {
		c.mu.Lock()
		for !c.stopped && c.navQueue.Len() == 0 {
			c.cond.Wait()
		}
		if c.stopped {
			c.mu.Unlock()
			return
		}
		key, action, count, longPress, ok := c.navQueue.PopBatch()
		c.mu.Unlock()
		if !ok {
			continue
		}

		intervalMs := 35
		if isVolumeKey(key) {
			intervalMs = 45
		}
		durationMs := 45
		if longPress {
			durationMs = 800
		}
		body := map[string]any{
			"action":       "key",
			"key":          key,
			"count":        count,
			"intervalMs":   intervalMs,
			"durationMs":   durationMs,
			"waitChangeMs": 0,
			"fast":         true,
		}
		if longPress {
			body["longPress"] = true
		}

		ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
		t0 := time.Now()
		res, err := c.requestJSON(ctx, http.MethodPost, "/act", body)
		cancel()
		rtt := time.Since(t0).Milliseconds()

		if err != nil {
			log.Printf("key=%s action=%s x%d failed (%dms): %v", key, action, count, rtt, err)
			c.mu.Lock()
			if c.navQueue.Len() > 2 {
				c.navQueue.Clear()
			}
			c.mu.Unlock()
			continue
		}

		c.lastRTTMs.Store(rtt)
		resOK, _ := res["ok"].(bool)
		via, _ := res["via"].(string)
		suffix := ""
		if longPress {
			suffix += " (long)"
		} else if action == "repeat" {
			suffix += " (repeat)"
		}
		if count > 1 {
			suffix += fmt.Sprintf(" x%d", count)
		}
		log.Printf("key=%s%s via=%s tv=%dms ok=%v", key, suffix, via, rtt, resOK)

		if !resOK {
			detail, _ := res["detail"].(string)
			log.Printf("key=%s rejected by TV: %s", key, detail)
			if key == "menu" {
				go c.SendIRKey("menu")
				go c.bootstrapHelperAsync("", false)
			} else if longPress {
				go c.bootstrapHelperAsync(key, true)
			}
		}
	}
}

func (c *TVFastClient) runToggleMute() {
	defer func() {
		c.muteMu.Lock()
		c.muteInFlight = false
		c.muteMu.Unlock()
	}()
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
	defer cancel()

	// Prefer native hardware uinput KEY_MUTE (~15ms single round-trip)
	res, err := c.requestJSON(ctx, http.MethodPost, "/act", map[string]any{
		"action":       "key",
		"key":          "mute",
		"count":        1,
		"durationMs":   45,
		"waitChangeMs": 0,
		"fast":         true,
	})
	if err == nil {
		via, _ := res["via"].(string)
		ok, _ := res["ok"].(bool)
		if ok && strings.Contains(via, "uinput") {
			log.Printf("mute via=%s tv=%dms", via, time.Since(t0).Milliseconds())
			return
		}
	}

	// Fallback when uinput helper is offline: explicit GET /media + AudioManager toggle
	media, err := c.requestJSON(ctx, http.MethodGet, "/media", nil)
	if err != nil {
		log.Printf("mute toggle failed: %v", err)
		return
	}
	muted, _ := media["muted"].(bool)
	targetMute := !muted
	_, err = c.requestJSON(ctx, http.MethodPost, "/act", map[string]any{
		"action": "set_volume",
		"mute":   targetMute,
		"showUi": true,
		"fast":   true,
	})
	if err != nil {
		log.Printf("mute fallback failed: %v", err)
		return
	}
	log.Printf("mute -> muted=%v tv=%dms", targetMute, time.Since(t0).Milliseconds())
}

func (c *TVFastClient) runLaunchApp(app, sourceKey string) {
	cfg := c.cfgCache.GetTVConfig()
	pkg := ResolveAppPackage(app, cfg.AppAliases)
	if pkg == "" {
		log.Printf("shortcut %s->%s: unresolved package", sourceKey, app)
		return
	}
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
	defer cancel()
	res, err := c.requestJSON(ctx, http.MethodPost, "/act", map[string]any{
		"action":           "launch_app",
		"package":          pkg,
		"waitForegroundMs": 0,
		"settleMs":         0,
	})
	if err != nil {
		log.Printf("shortcut %s->%s failed: %v", sourceKey, pkg, err)
		return
	}
	log.Printf("shortcut %s -> %s ok=%v tv=%dms", sourceKey, pkg, res["ok"], time.Since(t0).Milliseconds())
}

func (c *TVFastClient) runTogglePower() {
	defer func() {
		c.powerMu.Lock()
		c.powerInFlight = false
		c.powerMu.Unlock()
	}()

	online, awake, screenOff, tvSvcReady := false, false, false, false
	ctxProbe, cancelProbe := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	if st, err := c.requestJSON(ctxProbe, http.MethodGet, "/status", nil); err == nil {
		online, _ = st["ok"].(bool)
		awake, _ = st["awake"].(bool)
		screenOff, _ = st["screenOff"].(bool)
		tvSvcReady, _ = st["tvServiceReady"].(bool)
	}
	cancelProbe()

	if online && screenOff {
		ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
		res, err := c.requestJSON(ctx, http.MethodPost, "/act", map[string]any{"action": "wake"})
		cancel()
		log.Printf("power toggle -> wake from screenOff ok=%v err=%v", res["ok"], err)
		return
	}

	if online && awake && tvSvcReady {
		ctx, cancel := context.WithTimeout(context.Background(), 3000*time.Millisecond)
		sleepRes, err := c.requestJSON(ctx, http.MethodPost, "/act", map[string]any{"action": "sleep"})
		cancel()
		if err == nil && sleepRes["ok"] == true {
			time.Sleep(1400 * time.Millisecond)
			ctxAfter, cancelAfter := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			after, afterErr := c.requestJSON(ctxAfter, http.MethodGet, "/status", nil)
			cancelAfter()
			if afterErr != nil || after["awake"] != true {
				log.Printf("power toggle -> native sleep verified")
				return
			}
		}
	}

	ok := c.SendIRKey("power")
	log.Printf("power toggle -> IR ok=%v (was online=%v awake=%v)", ok, online, awake)
}

func (c *TVFastClient) SendIRKey(keyName string) bool {
	if c.irSender != nil {
		return c.irSender(keyName)
	}
	preset, ok := irPresetKeys[keyName]
	if !ok {
		return false
	}
	cfg := c.cfgCache.GetTVConfig()
	user, host, port, valid := ParseSSHTarget(cfg.IRSSHTarget)
	if !valid {
		log.Printf("IR fallback for %s skipped: irSshTarget not configured", keyName)
		return false
	}
	code := EncodeXiaomiIRFrame(preset.Device, preset.Func, preset.Frames)
	payload, _ := json.Marshal(map[string]any{"freq": defaultIRFreqHz, "code": code})
	quoted := "'" + strings.ReplaceAll(string(payload), "'", `'\''`) + "'"
	remoteCmd := "ubus -t 3 call ir_agent play " + quoted

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ssh",
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=5",
		"-o", "StrictHostKeyChecking=accept-new",
		"-o", "HostKeyAlgorithms=+ssh-rsa",
		"-o", "PubkeyAcceptedAlgorithms=+ssh-rsa",
		"-p", strconv.Itoa(port),
		fmt.Sprintf("%s@%s", user, host),
		remoteCmd,
	)
	err := cmd.Run()
	log.Printf("IR %s (%s) -> ok=%v", keyName, preset.Label, err == nil)
	return err == nil
}

func (c *TVFastClient) bootstrapHelperAsync(retryKey string, longPress bool) {
	c.bootMu.Lock()
	if time.Since(c.lastHelperBoot) < 30*time.Second {
		c.bootMu.Unlock()
		return
	}
	c.lastHelperBoot = time.Now()
	c.bootMu.Unlock()

	cfg := c.cfgCache.GetTVConfig()
	if strings.TrimSpace(cfg.ADBTarget) == "" || c.repoRoot == "" {
		return
	}
	script := filepath.Join(c.repoRoot, "tools", "tv-root-helper", "start-helper.sh")
	bin := filepath.Join(c.repoRoot, "tools", "tv-root-helper", "build", "friday-tv-helper")
	if _, err := os.Stat(script); err != nil {
		return
	}
	if _, err := os.Stat(bin); err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	if err := exec.CommandContext(ctx, "bash", script, cfg.ADBTarget, bin).Run(); err != nil {
		log.Printf("friday-tv-helper bootstrap failed: %v", err)
		return
	}
	log.Printf("friday-tv-helper bootstrap ok")
	if retryKey != "" {
		body := map[string]any{
			"action":       "key",
			"key":          retryKey,
			"count":        1,
			"waitChangeMs": 0,
			"fast":         true,
		}
		if longPress {
			body["longPress"] = true
			body["durationMs"] = 800
		}
		rctx, rcancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
		_, _ = c.requestJSON(rctx, http.MethodPost, "/act", body)
		rcancel()
	}
}
