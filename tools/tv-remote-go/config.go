package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type TVConfig struct {
	TVHost      string              `json:"tvHost"`
	AgentPort   int                 `json:"agentPort"`
	TVToken     string              `json:"tvToken"`
	IRSSHTarget string              `json:"irSshTarget"`
	ADBTarget   string              `json:"adbTarget"`
	AppAliases  map[string][]string `json:"appAliases"`
}

type RemoteConfig struct {
	Enabled          *bool  `json:"enabled,omitempty"`
	MAC              string `json:"mac,omitempty"`
	ChannelID        string `json:"channelId,omitempty"`
	TargetID         string `json:"targetId,omitempty"`
	YouTubeApp       string `json:"youtubeApp,omitempty"`
	NetflixApp       string `json:"netflixApp,omitempty"`
	InputKey         string `json:"inputKey,omitempty"`
	HoldThresholdMs  int    `json:"holdThresholdMs,omitempty"`
	MaxHandsfreeMs   int    `json:"maxHandsfreeMs,omitempty"`
	MaxPTTMs         int    `json:"maxPttMs,omitempty"`
	OKLongPressMs    int    `json:"okLongPressMs,omitempty"`
	RepeatDelayMs    int    `json:"repeatDelayMs,omitempty"`
	RepeatIntervalMs int    `json:"repeatIntervalMs,omitempty"`
}

type ConfigCache struct {
	mu               sync.Mutex
	fridayHome       string
	tvConfigPath     string
	remoteConfigPath string
	tvMtime          time.Time
	tvCfg            TVConfig
	remoteMtime      time.Time
	remoteCfg        RemoteConfig
}

func NewConfigCache(fridayHome string) *ConfigCache {
	return &ConfigCache{
		fridayHome:       fridayHome,
		tvConfigPath:     filepath.Join(fridayHome, "mcp", "tv", "config.json"),
		remoteConfigPath: filepath.Join(fridayHome, "plugins", "tv-remote", "config.json"),
	}
}

func (c *ConfigCache) GetTVConfig() TVConfig {
	c.mu.Lock()
	defer c.mu.Unlock()
	if st, err := os.Stat(c.tvConfigPath); err == nil && !st.ModTime().Equal(c.tvMtime) {
		if raw, err := os.ReadFile(c.tvConfigPath); err == nil {
			var parsed TVConfig
			if json.Unmarshal(raw, &parsed) == nil {
				if parsed.AgentPort <= 0 {
					parsed.AgentPort = 8989
				}
				c.tvCfg = parsed
				c.tvMtime = st.ModTime()
			}
		}
	}
	out := c.tvCfg
	if out.AgentPort <= 0 {
		out.AgentPort = 8989
	}
	return out
}

func (c *ConfigCache) GetRemoteConfig() RemoteConfig {
	c.mu.Lock()
	defer c.mu.Unlock()
	if st, err := os.Stat(c.remoteConfigPath); err == nil && !st.ModTime().Equal(c.remoteMtime) {
		if raw, err := os.ReadFile(c.remoteConfigPath); err == nil {
			var parsed RemoteConfig
			if json.Unmarshal(raw, &parsed) == nil {
				c.remoteCfg = parsed
				c.remoteMtime = st.ModTime()
			}
		}
	}
	return c.remoteCfg
}

func ResolveFridayHome(explicit string) string {
	for _, cand := range []string{
		strings.TrimSpace(explicit),
		strings.TrimSpace(os.Getenv("FRIDAY_HOME")),
		strings.TrimSpace(os.Getenv("SUPER_AGENT_HOME")),
	} {
		if cand != "" {
			if abs, err := filepath.Abs(cand); err == nil {
				return abs
			}
			return cand
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		home = "/home/duty"
	}
	fridayDir := filepath.Join(home, ".friday")
	if _, err := os.Stat(fridayDir); err == nil {
		return fridayDir
	}
	legacyDir := filepath.Join(home, ".super-agent")
	if _, err := os.Stat(legacyDir); err == nil {
		return legacyDir
	}
	return fridayDir
}

func AtomicWriteJSON(path string, payload any) {
	if path == "" {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	dir := filepath.Dir(path)
	_ = os.MkdirAll(dir, 0o700)
	tmp := fmt.Sprintf("%s.%d.%d.tmp", path, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = os.Chmod(tmp, 0o600)
	_ = os.Rename(tmp, path)
}

func RandomHex(nBytes int) string {
	buf := make([]byte, nBytes)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

var builtinAppAliases = map[string][]string{
	"com.bili.tv.bili_tv_app": {"bili", "bilibili", "b站", "哔哩哔哩", "bilitv"},
	"org.smarttube.stable":    {"youtube", "油管", "smarttube", "yt"},
	"com.spocky.projengmenu":  {"home", "桌面", "主页", "projectivy"},
	"com.huawei.himovceie":    {"tvbox", "影视", "影视仓"},
}

var packageNameRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$`)

func ResolveAppPackage(rawApp string, configured map[string][]string) string {
	query := strings.TrimSpace(rawApp)
	if query == "" {
		return ""
	}
	lower := strings.ToLower(query)

	merged := make(map[string][]string, len(builtinAppAliases)+len(configured))
	for pkg, aliases := range builtinAppAliases {
		merged[pkg] = append([]string(nil), aliases...)
	}
	for pkg, aliases := range configured {
		merged[pkg] = append(merged[pkg], aliases...)
	}

	if _, ok := merged[query]; ok {
		return query
	}
	for pkg, aliases := range merged {
		for _, a := range aliases {
			al := strings.ToLower(strings.TrimSpace(a))
			if al != "" && (al == lower || strings.Contains(lower, al)) {
				return pkg
			}
		}
	}
	if packageNameRe.MatchString(query) {
		return query
	}
	return ""
}

type IRPreset struct {
	Device byte
	Func   byte
	Frames int
	Label  string
}

var irPresetKeys = map[string]IRPreset{
	"power": {Device: 0x3C, Func: 0xCC, Frames: 4, Label: "电源"},
	"menu":  {Device: 0x86, Func: 0x04, Frames: 2, Label: "菜单"},
}

const defaultIRFreqHz = 38000

// EncodeXiaomiIRFrame encodes Xiaomi/Redmi TV 20-bit 4-PPM IR pulse train.
func EncodeXiaomiIRFrame(deviceByte, funcByte byte, frames int) string {
	if frames < 1 {
		frames = 1
	} else if frames > 16 {
		frames = 16
	}
	d := uint32(deviceByte)
	f := uint32(funcByte)
	checksum := ((d >> 4) & 0xF) ^ (d & 0xF) ^ ((f >> 4) & 0xF) ^ (f & 0xF)
	value20 := (d << 12) | (f << 4) | (checksum & 0xF)

	single := make([]string, 0, 24)
	single = append(single, "1000", "570")
	for shift := 18; shift >= 0; shift -= 2 {
		sym := int((value20 >> uint(shift)) & 0x3)
		single = append(single, "600", strconv.Itoa(570+sym*300))
	}
	single = append(single, "600", "10510")

	all := make([]string, 0, len(single)*frames)
	for i := 0; i < frames; i++ {
		all = append(all, single...)
	}
	return strings.Join(all, ",")
}

var sshIdentRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

func ParseSSHTarget(raw string) (user, host string, port int, ok bool) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return "", "", 0, false
	}
	if strings.HasPrefix(strings.ToLower(cleaned), "ssh://") {
		cleaned = cleaned[6:]
	}
	if idx := strings.IndexByte(cleaned, '='); idx > 0 {
		cleaned = strings.TrimSpace(cleaned[idx+1:])
	}
	user = "root"
	hostPort := cleaned
	if idx := strings.LastIndexByte(cleaned, '@'); idx >= 0 {
		user = strings.TrimSpace(cleaned[:idx])
		hostPort = strings.TrimSpace(cleaned[idx+1:])
	}
	port = 22
	host = hostPort
	if idx := strings.LastIndexByte(hostPort, ':'); idx > 0 && !strings.HasSuffix(hostPort, "]") {
		if p, err := strconv.Atoi(hostPort[idx+1:]); err == nil && p >= 1 && p <= 65535 {
			host = hostPort[:idx]
			port = p
		}
	}
	host = strings.TrimSpace(host)
	if host == "" || !sshIdentRe.MatchString(host) || !sshIdentRe.MatchString(user) {
		return "", "", 0, false
	}
	return user, host, port, true
}
