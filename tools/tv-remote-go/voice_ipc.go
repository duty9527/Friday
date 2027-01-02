package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"time"
)

type FridayVoiceIPC struct {
	socketPath string
	dataDir    string
}

func NewFridayVoiceIPC(fridayHome, dataDir string) *FridayVoiceIPC {
	return &FridayVoiceIPC{
		socketPath: filepath.Join(fridayHome, "service.sock"),
		dataDir:    dataDir,
	}
}

func (f *FridayVoiceIPC) sendIPC(payload map[string]any, timeout time.Duration) (map[string]any, error) {
	if _, err := os.Stat(f.socketPath); err != nil {
		return nil, fmt.Errorf("friday socket missing: %w", err)
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	raw = append(raw, '\n')

	conn, err := net.DialTimeout("unix", f.socketPath, timeout)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout))
	if _, err := conn.Write(raw); err != nil {
		return nil, err
	}
	line, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil {
		return nil, err
	}
	var resp map[string]any
	if err := json.Unmarshal(line, &resp); err != nil {
		return nil, err
	}
	return resp, nil
}

func (f *FridayVoiceIPC) NotifyPhaseAsync(phase, channelID, targetID string) {
	msg := map[string]any{
		"command": "tv-remote-voice-phase",
		"phase":   phase,
	}
	if channelID != "" {
		msg["channelId"] = channelID
	}
	if targetID != "" {
		msg["targetId"] = targetID
	}
	go func() {
		if _, err := f.sendIPC(msg, 3*time.Second); err != nil {
			log.Printf("Friday voice phase IPC (%s) skipped: %v", phase, err)
		}
	}()
}

type VoiceUtterancePayload struct {
	PCMBytes    []byte
	SampleRate  int
	DurationMs  int
	Mode        string
	Frames      int
	SyncCount   int
	SyncExact   int
	SyncResyncs int
	ChannelID   string
	TargetID    string
}

func (f *FridayVoiceIPC) SubmitUtteranceAsync(u VoiceUtterancePayload) {
	if err := os.MkdirAll(f.dataDir, 0o700); err != nil {
		log.Printf("Friday voice mkdir failed: %v", err)
		return
	}
	fname := fmt.Sprintf("voice-%d-%s.pcm", time.Now().UnixMilli(), RandomHex(4))
	pcmPath := filepath.Join(f.dataDir, fname)
	tmpPath := pcmPath + ".tmp"
	if err := os.WriteFile(tmpPath, u.PCMBytes, 0o600); err != nil {
		log.Printf("Friday voice PCM write failed: %v", err)
		return
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, pcmPath); err != nil {
		_ = os.Remove(tmpPath)
		log.Printf("Friday voice PCM rename failed: %v", err)
		return
	}

	msg := map[string]any{
		"command":     "tv-remote-voice-utterance",
		"pcmPath":     pcmPath,
		"sampleRate":  u.SampleRate,
		"durationMs":  u.DurationMs,
		"mode":        u.Mode,
		"frames":      u.Frames,
		"syncCount":   u.SyncCount,
		"syncExact":   u.SyncExact,
		"syncResyncs": u.SyncResyncs,
	}
	if u.ChannelID != "" {
		msg["channelId"] = u.ChannelID
	}
	if u.TargetID != "" {
		msg["targetId"] = u.TargetID
	}

	go func() {
		resp, err := f.sendIPC(msg, 15*time.Second)
		if err != nil || resp["ok"] != true {
			_ = os.Remove(pcmPath)
			log.Printf("Friday voice utterance IPC failed (resp=%v err=%v)", resp, err)
		}
	}()
}
