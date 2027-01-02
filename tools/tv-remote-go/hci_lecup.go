package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	btProtoHCI         = 1
	solHCI             = 0
	hciFilterOpt       = 2
	hciGetConnList     = 0x800448d4
	hciCmdPacket       = 0x01
	hciEventPacket     = 0x04
	evtCmdStatus       = 0x0F
	leLinkType         = 0x80
	hciCmdLEConnUpdate = 0x2013
	maxHCIConns        = 32
)

func parseBDAddr(mac string) ([6]byte, error) {
	var addr [6]byte
	parts := strings.Split(strings.TrimSpace(mac), ":")
	if len(parts) != 6 {
		return addr, fmt.Errorf("invalid MAC %q", mac)
	}
	for i := 0; i < 6; i++ {
		v, err := strconv.ParseUint(parts[i], 16, 8)
		if err != nil {
			return addr, fmt.Errorf("invalid MAC %q: %w", mac, err)
		}
		// BlueZ bdaddr_t stores octets in little-endian (reversed) order.
		addr[5-i] = byte(v)
	}
	return addr, nil
}

// ApplyBLEConnUpdateNative sends HCI_LE_Connection_Update (0x2013) directly over a raw
// AF_BLUETOOTH socket. Requires cap_net_raw,cap_net_admin=ep on the binary.
// Uses G9N9N's native 7.5ms/latency=0 interval with an 8000ms supervision timeout so
// Intel 3165's 7-packet LE ACL buffer never overflows with HCI 0x3d MIC Failure and
// brief 2.4GHz interference bursts don't trigger premature Connection Timeout drops.
func ApplyBLEConnUpdateNative(mode, mac string, devID int) error {
	var minInt, maxInt, latency, timeout uint16
	switch mode {
	case "voice":
		minInt, maxInt, latency, timeout = 6, 6, 0, 800 // 7.5ms, latency=0, 8000ms timeout
	case "nav":
		minInt, maxInt, latency, timeout = 12, 12, 4, 1000 // 15ms, latency=4, 10000ms timeout
	case "idle":
		minInt, maxInt, latency, timeout = 16, 16, 10, 1000 // 20ms, latency=10, 10000ms timeout (G9N9N native PPCP)
	default:
		return fmt.Errorf("invalid BLE profile mode %q", mode)
	}

	target, err := parseBDAddr(mac)
	if err != nil {
		return err
	}

	fd, err := unix.Socket(unix.AF_BLUETOOTH, unix.SOCK_RAW|unix.SOCK_CLOEXEC, btProtoHCI)
	if err != nil {
		return fmt.Errorf("socket(BTPROTO_HCI): %w", err)
	}
	defer unix.Close(fd)

	// struct sockaddr_hci { sa_family_t(2), uint16 dev(2), uint16 channel(2) } = 6 bytes
	var sa [6]byte
	binary.LittleEndian.PutUint16(sa[0:2], unix.AF_BLUETOOTH)
	binary.LittleEndian.PutUint16(sa[2:4], uint16(devID))
	binary.LittleEndian.PutUint16(sa[4:6], 0) // HCI_CHANNEL_RAW
	if _, _, errno := unix.Syscall(unix.SYS_BIND, uintptr(fd), uintptr(unsafe.Pointer(&sa[0])), uintptr(len(sa))); errno != 0 {
		return fmt.Errorf("bind(hci%d): %w", devID, errno)
	}

	// struct hci_conn_list_req (4 bytes) + maxHCIConns * struct hci_conn_info (16 bytes)
	clBuf := make([]byte, 4+maxHCIConns*16)
	binary.LittleEndian.PutUint16(clBuf[0:2], uint16(devID))
	binary.LittleEndian.PutUint16(clBuf[2:4], maxHCIConns)
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(hciGetConnList), uintptr(unsafe.Pointer(&clBuf[0]))); errno != 0 {
		return fmt.Errorf("ioctl(HCIGETCONNLIST): %w", errno)
	}

	connNum := int(binary.LittleEndian.Uint16(clBuf[2:4]))
	if connNum > maxHCIConns {
		connNum = maxHCIConns
	}
	found := false
	var handle uint16
	for i := 0; i < connNum; i++ {
		off := 4 + i*16
		var bd [6]byte
		copy(bd[:], clBuf[off+2:off+8])
		linkType := clBuf[off+8]
		if bd == target && linkType == leLinkType {
			handle = binary.LittleEndian.Uint16(clBuf[off : off+2])
			found = true
			break
		}
	}
	if !found {
		return fmt.Errorf("no active LE connection for %s on hci%d", mac, devID)
	}

	// struct hci_filter (16 bytes): type_mask(4), event_mask[2](8), opcode(2), pad(2)
	var flt [16]byte
	binary.LittleEndian.PutUint32(flt[0:4], 1<<hciEventPacket)
	binary.LittleEndian.PutUint32(flt[4:8], 1<<evtCmdStatus)
	binary.LittleEndian.PutUint16(flt[12:14], hciCmdLEConnUpdate)
	_, _, _ = unix.Syscall6(
		unix.SYS_SETSOCKOPT,
		uintptr(fd),
		uintptr(solHCI),
		uintptr(hciFilterOpt),
		uintptr(unsafe.Pointer(&flt[0])),
		uintptr(len(flt)),
		0,
	)

	var pkt [18]byte
	pkt[0] = hciCmdPacket
	binary.LittleEndian.PutUint16(pkt[1:3], hciCmdLEConnUpdate)
	pkt[3] = 14
	binary.LittleEndian.PutUint16(pkt[4:6], handle)
	binary.LittleEndian.PutUint16(pkt[6:8], minInt)
	binary.LittleEndian.PutUint16(pkt[8:10], maxInt)
	binary.LittleEndian.PutUint16(pkt[10:12], latency)
	binary.LittleEndian.PutUint16(pkt[12:14], timeout)
	binary.LittleEndian.PutUint16(pkt[14:16], 0)
	binary.LittleEndian.PutUint16(pkt[16:18], 0)

	if n, err := unix.Write(fd, pkt[:]); err != nil || n != len(pkt) {
		return fmt.Errorf("write(HCI_LE_Connection_Update): %v", err)
	}

	pfds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	if pr, err := unix.Poll(pfds, 150); err == nil && pr > 0 {
		var resp [64]byte
		if n, err := unix.Read(fd, resp[:]); err == nil && n >= 7 && resp[0] == hciEventPacket && resp[1] == evtCmdStatus {
			if resp[3] != 0 {
				return fmt.Errorf("HCI_LE_Connection_Update status=0x%02x", resp[3])
			}
		}
	}
	return nil
}

// ApplyBLEConnUpdate tries built-in native HCI first, falling back to an external
// capability-scoped helper binary if the Go binary hasn't been granted cap_net_raw yet.
func ApplyBLEConnUpdate(mode, mac string, devID int, fallbackBin string) (via string, err error) {
	if err = ApplyBLEConnUpdateNative(mode, mac, devID); err == nil {
		return "native-hci", nil
	}
	nativeErr := err
	if fallbackBin != "" {
		if info, statErr := os.Stat(fallbackBin); statErr == nil && !info.IsDir() {
			runHelper := func(m string) (string, error) {
				ctx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
				defer cancel()
				cmd := exec.CommandContext(ctx, fallbackBin, m, mac, strconv.Itoa(devID))
				out, runErr := cmd.CombinedOutput()
				return strings.TrimSpace(string(out)), runErr
			}
			if out, runErr := runHelper(mode); runErr == nil {
				return "helper-bin", nil
			} else if mode == "nav" && strings.Contains(out, "Invalid mode") {
				// Graceful compatibility with pre-installed friday-ble-lecup binaries that only accept voice|idle
				if out2, runErr2 := runHelper("idle"); runErr2 == nil {
					return "helper-bin(idle)", nil
				} else {
					return "", fmt.Errorf("native(%v); helper(%v: %s)", nativeErr, runErr2, out2)
				}
			} else {
				return "", fmt.Errorf("native(%v); helper(%v: %s)", nativeErr, runErr, out)
			}
		}
	}
	return "", nativeErr
}
