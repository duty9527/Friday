package main

import (
	"flag"
	"log"
	"os"
)

func main() {
	log.SetFlags(0)
	log.SetPrefix("[tv-remote-go] ")

	opts := DaemonOptions{}
	flag.StringVar(&opts.Home, "home", "", "Friday data home (default: ~/.friday or ~/.super-agent)")
	flag.StringVar(&opts.MAC, "mac", "", "Optional remote MAC address (auto-detects paired G9N9N if omitted)")
	flag.StringVar(&opts.InputMode, "input", "gatt", "HID input transport: gatt (direct AcquireNotify, default) or evdev")
	flag.StringVar(&opts.LecupBin, "lecup-bin", "/usr/local/bin/friday-ble-lecup", "Fallback BLE LE connection update helper when binary lacks cap_net_raw")
	flag.IntVar(&opts.HoldThresholdMs, "hold-threshold-ms", 700, "Voice hold threshold separating hands-free vs PTT")
	flag.IntVar(&opts.MaxHandsfreeMs, "max-handsfree-ms", 60000, "Max hands-free recording duration (ms)")
	flag.IntVar(&opts.MaxPTTMs, "max-ptt-ms", 20000, "Max PTT recording duration (ms)")
	flag.IntVar(&opts.OKLongPressMs, "ok-long-press-ms", 450, "OK key long-press threshold (ms)")
	flag.IntVar(&opts.RepeatDelayMs, "repeat-delay-ms", 380, "Initial delay before key auto-repeat (ms)")
	flag.IntVar(&opts.RepeatIntervalMs, "repeat-interval-ms", 115, "Key auto-repeat interval (ms)")
	flag.IntVar(&opts.MaxRepeatTicks, "max-repeat-ticks", 25, "Hard safety cap on consecutive auto-repeat ticks to prevent runaway keys")
	flag.Parse()

	daemon := NewStandaloneDaemon(opts)
	if err := daemon.Run(); err != nil {
		log.Printf("fatal: %v", err)
		os.Exit(1)
	}
}
