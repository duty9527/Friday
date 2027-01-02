/*
 * friday-ble-lecup.c — Minimal least-privilege helper to switch an active BLE
 * connection between low-latency voice streaming (7.5ms, latency=0) and idle
 * power-saving (20ms, latency=10) via HCI_LE_Connection_Update (0x2013).
 *
 * Why this exists:
 *   Intel 3165 (8087:0a2a) has an LE ACL buffer of only 7 packets. When a
 *   Google G9N9N remote drops to 20ms/latency=10 while idle, each 240-byte
 *   ATVV audio frame (10 x 27B LL packets) overflows the 7-packet buffer and
 *   triggers HCI 0x3d (Connection Terminated due to MIC Failure). Switching
 *   the remote's active handle back to its native PPCP (7.5ms, latency=0)
 *   spreads each 30ms frame across 4 connection events (2-3 packets/event).
 *
 * Build & install (least privilege — NO setuid root):
 *   gcc -O2 -Wall -Wextra -Werror -o friday-ble-lecup friday-ble-lecup.c
 *   sudo install -o root -g root -m 0755 friday-ble-lecup /usr/local/bin/friday-ble-lecup
 *   sudo setcap cap_net_raw,cap_net_admin=ep /usr/local/bin/friday-ble-lecup
 *
 * Usage:
 *   friday-ble-lecup <voice|nav|idle> <AA:BB:CC:DD:EE:FF> [hci_dev_id]
 */

#include <bluetooth/bluetooth.h>
#include <bluetooth/hci.h>
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

#define MAX_CONNS 32
#define LE_LINK_TYPE 0x80
#define HCI_CMD_LE_CONN_UPDATE 0x2013

static int parse_mac(const char *str, bdaddr_t *out) {
    unsigned int b[6];
    char extra = 0;
    if (!str || sscanf(str, "%2x:%2x:%2x:%2x:%2x:%2x%c",
                       &b[5], &b[4], &b[3], &b[2], &b[1], &b[0], &extra) != 6) {
        return -1;
    }
    for (int i = 0; i < 6; i++) {
        if (b[i] > 0xFF) return -1;
        out->b[i] = (uint8_t)b[i];
    }
    return 0;
}

static void put_le16(uint8_t *dst, uint16_t v) {
    dst[0] = (uint8_t)(v & 0xFF);
    dst[1] = (uint8_t)((v >> 8) & 0xFF);
}

int main(int argc, char **argv) {
    if (argc < 3 || argc > 4) {
        fprintf(stderr, "Usage: %s <voice|nav|idle> <AA:BB:CC:DD:EE:FF> [hci_dev_id]\n", argv[0]);
        return 2;
    }

    uint16_t min_interval = 0;
    uint16_t max_interval = 0;
    uint16_t latency = 0;
    uint16_t timeout = 0;

    if (strcmp(argv[1], "voice") == 0) {
        /* 7.5ms (6 * 1.25ms), latency=0, supervision timeout=8000ms (resilient to 2.4GHz bursts) */
        min_interval = 6;
        max_interval = 6;
        latency = 0;
        timeout = 800;
    } else if (strcmp(argv[1], "nav") == 0) {
        /* 15.0ms (12 * 1.25ms), latency=4, supervision timeout=10000ms */
        min_interval = 12;
        max_interval = 12;
        latency = 4;
        timeout = 1000;
    } else if (strcmp(argv[1], "idle") == 0) {
        /* 20.0ms (16 * 1.25ms), latency=10, supervision timeout=10000ms (G9N9N native PPCP) */
        min_interval = 16;
        max_interval = 16;
        latency = 10;
        timeout = 1000;
    } else {
        fprintf(stderr, "Invalid mode: %s (expected 'voice', 'nav', or 'idle')\n", argv[1]);
        return 2;
    }

    bdaddr_t target;
    if (parse_mac(argv[2], &target) != 0) {
        fprintf(stderr, "Invalid MAC address: %s\n", argv[2]);
        return 2;
    }

    int dev_id = 0;
    if (argc == 4) {
        char *end = NULL;
        long val = strtol(argv[3], &end, 10);
        if (!end || *end != '\0' || val < 0 || val > 15) {
            fprintf(stderr, "Invalid hci_dev_id: %s\n", argv[3]);
            return 2;
        }
        dev_id = (int)val;
    }

    int fd = socket(AF_BLUETOOTH, SOCK_RAW | SOCK_CLOEXEC, BTPROTO_HCI);
    if (fd < 0) {
        fprintf(stderr, "socket(BTPROTO_HCI) failed: %s\n", strerror(errno));
        return 1;
    }

    struct sockaddr_hci addr;
    memset(&addr, 0, sizeof(addr));
    addr.hci_family = AF_BLUETOOTH;
    addr.hci_dev = (unsigned short)dev_id;
    addr.hci_channel = HCI_CHANNEL_RAW;

    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        fprintf(stderr, "bind(hci%d) failed: %s\n", dev_id, strerror(errno));
        close(fd);
        return 1;
    }

    size_t req_size = sizeof(struct hci_conn_list_req) + MAX_CONNS * sizeof(struct hci_conn_info);
    struct hci_conn_list_req *cl = calloc(1, req_size);
    if (!cl) {
        close(fd);
        return 1;
    }
    cl->dev_id = (uint16_t)dev_id;
    cl->conn_num = MAX_CONNS;

    if (ioctl(fd, HCIGETCONNLIST, cl) < 0) {
        fprintf(stderr, "ioctl(HCIGETCONNLIST) failed: %s\n", strerror(errno));
        free(cl);
        close(fd);
        return 1;
    }

    int found = 0;
    uint16_t handle = 0;
    for (uint16_t i = 0; i < cl->conn_num; i++) {
        if (memcmp(&cl->conn_info[i].bdaddr, &target, sizeof(bdaddr_t)) == 0 &&
            cl->conn_info[i].type == LE_LINK_TYPE) {
            handle = cl->conn_info[i].handle;
            found = 1;
            break;
        }
    }
    free(cl);

    if (!found) {
        fprintf(stderr, "No active LE connection for %s on hci%d\n", argv[2], dev_id);
        close(fd);
        return 3;
    }

    /* Set filter to receive Command Status for HCI_LE_Connection_Update */
    struct hci_filter flt;
    memset(&flt, 0, sizeof(flt));
    flt.type_mask = (1U << HCI_EVENT_PKT);
    flt.event_mask[0] = (1U << EVT_CMD_STATUS);
    flt.opcode = htobs(HCI_CMD_LE_CONN_UPDATE);
    (void)setsockopt(fd, SOL_HCI, HCI_FILTER, &flt, sizeof(flt));

    uint8_t pkt[18];
    pkt[0] = HCI_COMMAND_PKT;
    put_le16(&pkt[1], HCI_CMD_LE_CONN_UPDATE);
    pkt[3] = 14;
    put_le16(&pkt[4], handle);
    put_le16(&pkt[6], min_interval);
    put_le16(&pkt[8], max_interval);
    put_le16(&pkt[10], latency);
    put_le16(&pkt[12], timeout);
    put_le16(&pkt[14], 0);
    put_le16(&pkt[16], 0);

    ssize_t wr = write(fd, pkt, sizeof(pkt));
    if (wr != (ssize_t)sizeof(pkt)) {
        fprintf(stderr, "write(HCI_LE_Connection_Update) failed: %s\n", strerror(errno));
        close(fd);
        return 1;
    }

    /* Brief bounded wait for HCI Command Status (<= 150ms) */
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;
    int pr = poll(&pfd, 1, 150);
    int status = 0;
    if (pr > 0) {
        uint8_t buf[64];
        ssize_t rd = read(fd, buf, sizeof(buf));
        if (rd >= 7 && buf[0] == HCI_EVENT_PKT && buf[1] == EVT_CMD_STATUS) {
            status = buf[3];
        }
    }

    close(fd);
    if (status != 0) {
        fprintf(stderr, "HCI_LE_Connection_Update(handle=%u, mode=%s) status=0x%02x\n",
                handle, argv[1], status);
        return 4;
    }
    return 0;
}
