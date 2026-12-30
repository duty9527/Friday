/*
 * friday-tv-helper — Lightweight loopback-only helper daemon for Friday TV Agent.
 *
 * Security & Privilege Model:
 *   - Runs as unprivileged `shell` (uid 2000, SELinux u:r:shell:s0) under SELinux Enforcing.
 *   - Zero persistent root process: a one-time `rootnow chgrp shell /dev/uinput` per cold boot
 *     grants `shell` group access to `/dev/uinput` (already permitted by plat_sepolicy for `shell`).
 *   - Listens strictly on 127.0.0.1:8990 and authenticates every request via constant-time
 *     comparison of the `X-TV-Token` header against `/data/local/tmp/friday-tv-helper.token` (0600).
 *   - Strictly allowlisted structured actions only (NO arbitrary shell execution endpoint):
 *       GET  /health      - daemon status, pid, uid, uinput readiness, uptime
 *       POST /key         - fast /dev/uinput key & native long-press injection (with `input` fallback)
 *       POST /tap         - coordinate tap injection via `/system/bin/input tap <x> <y>`
 *       POST /force_stop  - `am force-stop <pkg>` with strict package validation & critical-pkg guard
 *       GET  /screencap   - raw framebuffer capture via `screencap` (bypasses A11y 1s cooldown)
 *       GET  /sysinfo     - MemTotal/MemAvailable/Swap, uptime, thermal & AudioFlinger active tracks
 */

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/uinput.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define HELPER_VERSION "1.1.0"
#define DEFAULT_PORT 8990
#define DEFAULT_TOKEN_PATH "/data/local/tmp/friday-tv-helper.token"
#define DEFAULT_PID_PATH "/data/local/tmp/friday-tv-helper.pid"
#define MAX_REQ_BYTES 32768
#define MAX_SCREENCAP_BYTES (16 * 1024 * 1024)

static volatile sig_atomic_t g_stop = 0;
static int g_uinput_fd = -1;
static char g_token[256] = {0};
static size_t g_token_len = 0;
static time_t g_start_time = 0;

typedef struct {
    const char *name;
    int linux_code;   /* -1 means use Android `input keyevent` directly */
    int android_code; /* Android KeyEvent KEYCODE_* */
} key_map_entry_t;

/* Verified against TV's /system/usr/keylayout/Generic.kl */
static const key_map_entry_t KEY_MAP[] = {
    { "up",           103, 19  }, /* KEY_UP -> DPAD_UP */
    { "dpad_up",      103, 19  },
    { "down",         108, 20  }, /* KEY_DOWN -> DPAD_DOWN */
    { "dpad_down",    108, 20  },
    { "left",         105, 21  }, /* KEY_LEFT -> DPAD_LEFT */
    { "dpad_left",    105, 21  },
    { "right",        106, 22  }, /* KEY_RIGHT -> DPAD_RIGHT */
    { "dpad_right",   106, 22  },
    { "ok",           353, 23  }, /* KEY_SELECT -> DPAD_CENTER */
    { "center",       353, 23  },
    { "dpad_center",  353, 23  },
    { "enter",        353, 23  },
    { "select",       353, 23  },
    { "back",         158, 4   }, /* KEY_BACK -> BACK */
    { "home",         172, 3   }, /* KEY_HOMEPAGE -> HOME */
    { "menu",         139, 82  }, /* KEY_MENU -> MENU */
    { "recents",      580, 187 }, /* KEY_APPSELECT -> APP_SWITCH */
    { "app_switch",   580, 187 },
    { "del",          14,  67  }, /* KEY_BACKSPACE -> DEL */
    { "backspace",    14,  67  },
    { "escape",       1,   111 }, /* KEY_ESC -> ESCAPE */
    { "esc",          1,   111 },
    { "search",       217, 84  }, /* KEY_SEARCH -> SEARCH */
    { "page_up",      104, 92  }, /* KEY_PAGEUP -> PAGE_UP */
    { "page_down",    109, 93  }, /* KEY_PAGEDOWN -> PAGE_DOWN */
    { "channel_up",   402, 166 }, /* KEY_CHANNELUP -> CHANNEL_UP */
    { "channel_down", 403, 167 }, /* KEY_CHANNELDOWN -> CHANNEL_DOWN */
    { "vol_up",       115, 24  }, /* KEY_VOLUMEUP -> VOLUME_UP */
    { "vol_down",     114, 25  }, /* KEY_VOLUMEDOWN -> VOLUME_DOWN */
    { "mute",         113, 164 }, /* KEY_MUTE -> VOLUME_MUTE */
    { "play_pause",   164, 85  },
    { "play",         200, 126 },
    { "pause",        201, 127 },
    { "stop",         166, 86  },
    { "next",         163, 87  },
    { "previous",     165, 88  },
    { "fast_forward", 208, 90  },
    { "rewind",       168, 89  },
    { "sleep",        142, 223 }, /* KEY_SLEEP -> SLEEP */
    { "wakeup",       143, 224 }, /* KEY_WAKEUP -> WAKEUP */
    { "power",        116, 26  }, /* KEY_POWER -> POWER */
    /* Keys without a Generic.kl mapping: dispatch via `input keyevent <android_code>` */
    { "source",       -1,  178 }, /* KEYCODE_TV_INPUT */
    { "tv_input",     -1,  178 },
    { "settings",     -1,  176 }, /* KEYCODE_SETTINGS */
    { "info",         -1,  165 }, /* KEYCODE_INFO */
    { NULL,           -1,  -1  }
};

static const char *PROTECTED_PACKAGES[] = {
    "android",
    "com.android.systemui",
    "com.android.providers.settings",
    "com.android.shell",
    "mitv.service",
    "com.xiaomi.mitv.settings",
    "com.droidlogic",
    "local.friday.tvagent",
    "local.projectivy.guard",
    "com.spocky.projengmenu",
    NULL
};

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

static bool const_time_eq(const char *a, size_t alen, const char *b, size_t blen) {
    if (alen != blen || alen == 0) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < alen; i++) {
        diff |= (unsigned char)(a[i] ^ b[i]);
    }
    return diff == 0;
}

static bool load_token(const char *path) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return false;
    char buf[256];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) return false;
    buf[n] = '\0';
    while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r' || buf[n - 1] == ' ' || buf[n - 1] == '\t')) {
        buf[--n] = '\0';
    }
    if (n < 16) return false;
    memcpy(g_token, buf, (size_t)n + 1);
    g_token_len = (size_t)n;
    return true;
}

static void uinput_close(void) {
    if (g_uinput_fd >= 0) {
        ioctl(g_uinput_fd, UI_DEV_DESTROY);
        close(g_uinput_fd);
        g_uinput_fd = -1;
    }
}

static bool uinput_init(void) {
    int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK);
    if (fd < 0) return false;

    if (ioctl(fd, UI_SET_EVBIT, EV_KEY) < 0 || ioctl(fd, UI_SET_EVBIT, EV_SYN) < 0) {
        close(fd);
        return false;
    }

    for (size_t i = 0; KEY_MAP[i].name != NULL; i++) {
        if (KEY_MAP[i].linux_code >= 0) {
            ioctl(fd, UI_SET_KEYBIT, KEY_MAP[i].linux_code);
        }
    }

    struct uinput_setup usetup;
    memset(&usetup, 0, sizeof(usetup));
    usetup.id.bustype = BUS_VIRTUAL;
    usetup.id.vendor = 0x18d1;
    usetup.id.product = 0x4ee7;
    usetup.id.version = 1;
    snprintf(usetup.name, sizeof(usetup.name), "Friday TV Virtual Remote");

    if (ioctl(fd, UI_DEV_SETUP, &usetup) < 0 || ioctl(fd, UI_DEV_CREATE) < 0) {
        close(fd);
        return false;
    }

    g_uinput_fd = fd;
    /* Brief delay so Android InputReader registers the new virtual input device */
    usleep(120 * 1000);
    return true;
}

static bool uinput_emit(int type, int code, int value) {
    if (g_uinput_fd < 0) return false;
    struct input_event ev;
    memset(&ev, 0, sizeof(ev));
    gettimeofday(&ev.time, NULL);
    ev.type = (uint16_t)type;
    ev.code = (uint16_t)code;
    ev.value = value;
    ssize_t n = write(g_uinput_fd, &ev, sizeof(ev));
    return n == (ssize_t)sizeof(ev);
}

static bool uinput_press_key(int linux_code, int hold_ms) {
    if (g_uinput_fd < 0 || linux_code < 0) return false;
    if (hold_ms < 25) hold_ms = 25;
    if (hold_ms > 5000) hold_ms = 5000;
    if (!uinput_emit(EV_KEY, linux_code, 1)) return false;
    if (!uinput_emit(EV_SYN, SYN_REPORT, 0)) return false;
    usleep((useconds_t)hold_ms * 1000u);
    if (!uinput_emit(EV_KEY, linux_code, 0)) return false;
    if (!uinput_emit(EV_SYN, SYN_REPORT, 0)) return false;
    return true;
}

static int run_exec_capture(char *const argv[], uint8_t **out_buf, size_t *out_len, size_t max_bytes) {
    int pipefd[2];
    if (pipe(pipefd) < 0) return -1;

    pid_t pid = fork();
    if (pid < 0) {
        close(pipefd[0]);
        close(pipefd[1]);
        return -1;
    }
    if (pid == 0) {
        close(pipefd[0]);
        dup2(pipefd[1], STDOUT_FILENO);
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        close(pipefd[1]);
        execv(argv[0], argv);
        _exit(127);
    }

    close(pipefd[1]);
    size_t cap = 65536;
    size_t len = 0;
    uint8_t *buf = (uint8_t *)malloc(cap);
    if (!buf) {
        close(pipefd[0]);
        waitpid(pid, NULL, 0);
        return -1;
    }

    bool overflow = false;
    for (;;) {
        if (len + 16384 > cap) {
            if (cap >= max_bytes) {
                overflow = true;
                break;
            }
            size_t next_cap = cap * 2;
            if (next_cap > max_bytes) next_cap = max_bytes;
            uint8_t *nb = (uint8_t *)realloc(buf, next_cap);
            if (!nb) {
                overflow = true;
                break;
            }
            buf = nb;
            cap = next_cap;
        }
        ssize_t n = read(pipefd[0], buf + len, cap - len);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        len += (size_t)n;
    }
    close(pipefd[0]);

    int status = 0;
    waitpid(pid, &status, 0);

    if (overflow) {
        free(buf);
        return -2;
    }
    if (out_buf && out_len) {
        *out_buf = buf;
        *out_len = len;
    } else {
        free(buf);
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

static bool send_all(int fd, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, p + sent, len - sent, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        sent += (size_t)n;
    }
    return true;
}

static void send_http_response(int fd, int status, const char *status_text,
                               const char *content_type, const void *body, size_t body_len) {
    char hdr[512];
    int hlen = snprintf(hdr, sizeof(hdr),
                        "HTTP/1.1 %d %s\r\n"
                        "Content-Type: %s\r\n"
                        "Content-Length: %zu\r\n"
                        "Connection: close\r\n\r\n",
                        status, status_text, content_type, body_len);
    if (hlen > 0) {
        send_all(fd, hdr, (size_t)hlen);
        if (body && body_len > 0) {
            send_all(fd, body, body_len);
        }
    }
}

static void send_json(int fd, int status, const char *status_text, const char *json) {
    send_http_response(fd, status, status_text, "application/json; charset=utf-8", json, strlen(json));
}

/* Minimal safe JSON field extractors for flat request objects */
static bool json_extract_string(const char *json, const char *key, char *out, size_t out_sz) {
    char pat[96];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (*p != ':') return false;
    p++;
    while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (*p != '"') return false;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < out_sz) {
        if (*p == '\\' && p[1]) {
            p++;
        }
        out[i++] = *p++;
    }
    out[i] = '\0';
    return *p == '"';
}

static bool json_extract_bool(const char *json, const char *key, bool *out) {
    char pat[96];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (*p != ':') return false;
    p++;
    while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (strncmp(p, "true", 4) == 0) { *out = true; return true; }
    if (strncmp(p, "false", 5) == 0) { *out = false; return true; }
    return false;
}

static bool json_extract_int(const char *json, const char *key, int *out) {
    char pat[96];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (*p != ':') return false;
    p++;
    while (*p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (*p != '-' && !isdigit((unsigned char)*p)) return false;
    char *endptr = NULL;
    long v = strtol(p, &endptr, 10);
    if (endptr == p) return false;
    *out = (int)v;
    return true;
}

static bool is_valid_android_package(const char *pkg) {
    if (!pkg || !isalpha((unsigned char)pkg[0])) return false;
    size_t len = strlen(pkg);
    if (len < 3 || len > 128) return false;
    bool has_dot = false;
    bool prev_dot = false;
    for (size_t i = 0; i < len; i++) {
        char c = pkg[i];
        if (c == '.') {
            if (prev_dot || i + 1 == len) return false;
            has_dot = true;
            prev_dot = true;
        } else if (isalnum((unsigned char)c) || c == '_') {
            prev_dot = false;
        } else {
            return false;
        }
    }
    return has_dot;
}

static bool is_protected_package(const char *pkg) {
    for (size_t i = 0; PROTECTED_PACKAGES[i] != NULL; i++) {
        if (strcmp(pkg, PROTECTED_PACKAGES[i]) == 0) return true;
    }
    return false;
}

static void handle_health(int client_fd) {
    char resp[512];
    long uptime = (long)(time(NULL) - g_start_time);
    snprintf(resp, sizeof(resp),
             "{\"ok\":true,\"version\":\"%s\",\"pid\":%d,\"uid\":%d,\"uinputReady\":%s,\"uptimeSec\":%ld}",
             HELPER_VERSION, (int)getpid(), (int)getuid(),
             g_uinput_fd >= 0 ? "true" : "false", uptime);
    send_json(client_fd, 200, "OK", resp);
}

static void handle_key(int client_fd, const char *body) {
    char raw_key[64] = {0};
    if (!json_extract_string(body, "key", raw_key, sizeof(raw_key))) {
        send_json(client_fd, 400, "Bad Request", "{\"ok\":false,\"detail\":\"missing key\"}");
        return;
    }
    for (size_t i = 0; raw_key[i]; i++) {
        raw_key[i] = (char)tolower((unsigned char)raw_key[i]);
    }
    bool long_press = false;
    json_extract_bool(body, "longPress", &long_press);
    int duration_ms = long_press ? 800 : 35;
    json_extract_int(body, "durationMs", &duration_ms);
    if (long_press && duration_ms < 400) duration_ms = 800;
    if (duration_ms > 4500) duration_ms = 4500;

    const key_map_entry_t *entry = NULL;
    for (size_t i = 0; KEY_MAP[i].name != NULL; i++) {
        if (strcmp(KEY_MAP[i].name, raw_key) == 0) {
            entry = &KEY_MAP[i];
            break;
        }
    }
    if (!entry) {
        char err[192];
        snprintf(err, sizeof(err), "{\"ok\":false,\"detail\":\"unsupported helper key: %s\"}", raw_key);
        send_json(client_fd, 400, "Bad Request", err);
        return;
    }

    char resp[256];
    if (g_uinput_fd >= 0 && entry->linux_code >= 0) {
        bool ok = uinput_press_key(entry->linux_code, duration_ms);
        snprintf(resp, sizeof(resp),
                 "{\"ok\":%s,\"via\":\"helper_uinput\",\"key\":\"%s\",\"longPress\":%s,\"durationMs\":%d,\"detail\":\"uinput:%s(%d)\"}",
                 ok ? "true" : "false", entry->name, long_press ? "true" : "false",
                 duration_ms, entry->name, entry->linux_code);
        send_json(client_fd, ok ? 200 : 500, ok ? "OK" : "Internal Server Error", resp);
        return;
    }

    /* Fallback: /system/bin/input keyevent [--longpress] <android_code> */
    char code_str[16];
    snprintf(code_str, sizeof(code_str), "%d", entry->android_code);
    int rc;
    if (long_press) {
        char *argv[] = { "/system/bin/input", "keyevent", "--longpress", code_str, NULL };
        rc = run_exec_capture(argv, NULL, NULL, 4096);
    } else {
        char *argv[] = { "/system/bin/input", "keyevent", code_str, NULL };
        rc = run_exec_capture(argv, NULL, NULL, 4096);
    }
    bool ok = (rc == 0);
    snprintf(resp, sizeof(resp),
             "{\"ok\":%s,\"via\":\"helper_input\",\"key\":\"%s\",\"longPress\":%s,\"detail\":\"input_keyevent:%d(rc=%d)\"}",
             ok ? "true" : "false", entry->name, long_press ? "true" : "false",
             entry->android_code, rc);
    send_json(client_fd, ok ? 200 : 500, ok ? "OK" : "Internal Server Error", resp);
}

static void handle_tap(int client_fd, const char *body) {
    int x = -1, y = -1;
    if (!json_extract_int(body, "x", &x) || !json_extract_int(body, "y", &y)
        || x < 0 || x > 4096 || y < 0 || y > 4096) {
        send_json(client_fd, 400, "Bad Request", "{\"ok\":false,\"detail\":\"tap requires integer x,y in 0..4096\"}");
        return;
    }
    char x_str[16], y_str[16];
    snprintf(x_str, sizeof(x_str), "%d", x);
    snprintf(y_str, sizeof(y_str), "%d", y);
    char *argv[] = { "/system/bin/input", "tap", x_str, y_str, NULL };
    int rc = run_exec_capture(argv, NULL, NULL, 4096);
    bool ok = (rc == 0);
    char resp[256];
    snprintf(resp, sizeof(resp),
             "{\"ok\":%s,\"action\":\"click\",\"via\":\"helper_input_tap\",\"x\":%d,\"y\":%d,\"detail\":\"input_tap:%d,%d(rc=%d)\"}",
             ok ? "true" : "false", x, y, x, y, rc);
    send_json(client_fd, ok ? 200 : 500, ok ? "OK" : "Internal Server Error", resp);
}

static void handle_force_stop(int client_fd, const char *body) {
    char pkg[160] = {0};
    if (!json_extract_string(body, "package", pkg, sizeof(pkg)) || !is_valid_android_package(pkg)) {
        send_json(client_fd, 400, "Bad Request", "{\"ok\":false,\"detail\":\"invalid package name\"}");
        return;
    }
    if (is_protected_package(pkg)) {
        send_json(client_fd, 403, "Forbidden", "{\"ok\":false,\"detail\":\"cannot force-stop protected system package\"}");
        return;
    }
    char *argv[] = { "/system/bin/am", "force-stop", pkg, NULL };
    int rc = run_exec_capture(argv, NULL, NULL, 4096);
    char resp[256];
    bool ok = (rc == 0);
    snprintf(resp, sizeof(resp),
             "{\"ok\":%s,\"action\":\"force_stop\",\"via\":\"helper_am\",\"package\":\"%s\",\"detail\":\"force_stop_rc=%d\"}",
             ok ? "true" : "false", pkg, rc);
    send_json(client_fd, ok ? 200 : 500, ok ? "OK" : "Internal Server Error", resp);
}

static void handle_screencap(int client_fd) {
    char *argv[] = { "/system/bin/screencap", NULL };
    uint8_t *buf = NULL;
    size_t len = 0;
    int rc = run_exec_capture(argv, &buf, &len, MAX_SCREENCAP_BYTES);
    if (rc != 0 || !buf || len < 16) {
        free(buf);
        send_json(client_fd, 500, "Internal Server Error",
                  "{\"ok\":false,\"detail\":\"screencap failed\"}");
        return;
    }
    send_http_response(client_fd, 200, "OK", "application/octet-stream", buf, len);
    free(buf);
}

static long parse_meminfo_kb(const char *buf, const char *field) {
    const char *p = strstr(buf, field);
    if (!p) return -1;
    p += strlen(field);
    while (*p && !isdigit((unsigned char)*p) && *p != '\n') p++;
    if (!isdigit((unsigned char)*p)) return -1;
    return strtol(p, NULL, 10);
}

static void handle_sysinfo(int client_fd) {
    long mem_total_kb = -1, mem_avail_kb = -1, swap_total_kb = -1, swap_free_kb = -1;
    FILE *mf = fopen("/proc/meminfo", "r");
    if (mf) {
        char mbuf[4096];
        size_t n = fread(mbuf, 1, sizeof(mbuf) - 1, mf);
        mbuf[n] = '\0';
        fclose(mf);
        mem_total_kb = parse_meminfo_kb(mbuf, "MemTotal:");
        mem_avail_kb = parse_meminfo_kb(mbuf, "MemAvailable:");
        swap_total_kb = parse_meminfo_kb(mbuf, "SwapTotal:");
        swap_free_kb = parse_meminfo_kb(mbuf, "SwapFree:");
    }

    double sys_uptime = -1.0;
    FILE *uf = fopen("/proc/uptime", "r");
    if (uf) {
        if (fscanf(uf, "%lf", &sys_uptime) != 1) sys_uptime = -1.0;
        fclose(uf);
    }

    double soc_temp_c = -1.0;
    FILE *tf = fopen("/sys/class/thermal/thermal_zone0/temp", "r");
    if (tf) {
        long raw_t = 0;
        if (fscanf(tf, "%ld", &raw_t) == 1 && raw_t > 0) {
            soc_temp_c = raw_t > 1000 ? (raw_t / 1000.0) : (double)raw_t;
        }
        fclose(tf);
    }

    char resp[512];
    snprintf(resp, sizeof(resp),
             "{\"ok\":true,\"memTotalMb\":%.1f,\"memAvailableMb\":%.1f,\"swapTotalMb\":%.1f,\"swapUsedMb\":%.1f,\"systemUptimeSec\":%.0f,\"socTempC\":%.1f,\"uinputReady\":%s}",
             mem_total_kb > 0 ? mem_total_kb / 1024.0 : -1.0,
             mem_avail_kb > 0 ? mem_avail_kb / 1024.0 : -1.0,
             swap_total_kb >= 0 ? swap_total_kb / 1024.0 : -1.0,
             (swap_total_kb >= 0 && swap_free_kb >= 0) ? (swap_total_kb - swap_free_kb) / 1024.0 : -1.0,
             sys_uptime,
             soc_temp_c,
             g_uinput_fd >= 0 ? "true" : "false");
    send_json(client_fd, 200, "OK", resp);
}

static void handle_client(int client_fd) {
    struct timeval tv = { .tv_sec = 4, .tv_usec = 0 };
    setsockopt(client_fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(client_fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    char buf[MAX_REQ_BYTES + 1];
    size_t total = 0;
    char *hdr_end = NULL;
    int content_length = 0;

    while (total < MAX_REQ_BYTES) {
        ssize_t n = recv(client_fd, buf + total, MAX_REQ_BYTES - total, 0);
        if (n <= 0) break;
        total += (size_t)n;
        buf[total] = '\0';
        if (!hdr_end) {
            hdr_end = strstr(buf, "\r\n\r\n");
            if (hdr_end) {
                /* Parse Content-Length */
                const char *p = buf;
                while (p < hdr_end) {
                    const char *eol = strstr(p, "\r\n");
                    if (!eol || eol > hdr_end) break;
                    if (strncasecmp(p, "Content-Length:", 15) == 0) {
                        content_length = atoi(p + 15);
                        if (content_length < 0) content_length = 0;
                    }
                    p = eol + 2;
                }
            }
        }
        if (hdr_end) {
            size_t body_got = total - (size_t)((hdr_end + 4) - buf);
            if ((int)body_got >= content_length) break;
        }
    }

    if (!hdr_end) {
        send_json(client_fd, 400, "Bad Request", "{\"ok\":false,\"detail\":\"incomplete HTTP request\"}");
        return;
    }

    /* Parse request line */
    char method[16] = {0}, path[128] = {0};
    if (sscanf(buf, "%15s %127s", method, path) != 2) {
        send_json(client_fd, 400, "Bad Request", "{\"ok\":false,\"detail\":\"malformed request line\"}");
        return;
    }
    char *q = strchr(path, '?');
    if (q) *q = '\0';

    /* Verify X-TV-Token header */
    char req_token[256] = {0};
    const char *p = strstr(buf, "\r\n");
    if (p) {
        p += 2;
        while (p < hdr_end) {
            const char *eol = strstr(p, "\r\n");
            if (!eol || eol > hdr_end) break;
            if (strncasecmp(p, "X-TV-Token:", 11) == 0) {
                const char *v = p + 11;
                while (v < eol && (*v == ' ' || *v == '\t')) v++;
                size_t vlen = (size_t)(eol - v);
                if (vlen >= sizeof(req_token)) vlen = sizeof(req_token) - 1;
                memcpy(req_token, v, vlen);
                req_token[vlen] = '\0';
            }
            p = eol + 2;
        }
    }

    if (!const_time_eq(req_token, strlen(req_token), g_token, g_token_len)) {
        send_json(client_fd, 401, "Unauthorized", "{\"ok\":false,\"detail\":\"unauthorized\"}");
        return;
    }

    const char *body = hdr_end + 4;
    if (strcmp(method, "GET") == 0 && strcmp(path, "/health") == 0) {
        handle_health(client_fd);
    } else if (strcmp(method, "GET") == 0 && strcmp(path, "/screencap") == 0) {
        handle_screencap(client_fd);
    } else if (strcmp(method, "GET") == 0 && strcmp(path, "/sysinfo") == 0) {
        handle_sysinfo(client_fd);
    } else if (strcmp(method, "POST") == 0 && strcmp(path, "/key") == 0) {
        handle_key(client_fd, body);
    } else if (strcmp(method, "POST") == 0 && strcmp(path, "/tap") == 0) {
        handle_tap(client_fd, body);
    } else if (strcmp(method, "POST") == 0 && strcmp(path, "/force_stop") == 0) {
        handle_force_stop(client_fd, body);
    } else {
        send_json(client_fd, 404, "Not Found", "{\"ok\":false,\"detail\":\"not found\"}");
    }
}

int main(int argc, char **argv) {
    int port = DEFAULT_PORT;
    const char *token_path = DEFAULT_TOKEN_PATH;
    const char *pid_path = DEFAULT_PID_PATH;
    bool daemonize = false;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--daemon") == 0) {
            daemonize = true;
        } else if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--token-file") == 0 && i + 1 < argc) {
            token_path = argv[++i];
        } else if (strcmp(argv[i], "--pid-file") == 0 && i + 1 < argc) {
            pid_path = argv[++i];
        }
    }

    if (!load_token(token_path)) {
        fprintf(stderr, "friday-tv-helper: failed to load token from %s\n", token_path);
        return 1;
    }

    if (daemonize) {
        pid_t pid = fork();
        if (pid < 0) return 1;
        if (pid > 0) _exit(0);
        setsid();
        pid = fork();
        if (pid < 0) _exit(1);
        if (pid > 0) _exit(0);
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            dup2(devnull, STDIN_FILENO);
            dup2(devnull, STDOUT_FILENO);
            dup2(devnull, STDERR_FILENO);
            if (devnull > 2) close(devnull);
        }
    }

    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
    signal(SIGHUP, SIG_IGN);
    signal(SIGPIPE, SIG_IGN);

    FILE *pf = fopen(pid_path, "w");
    if (pf) {
        fprintf(pf, "%d\n", (int)getpid());
        fclose(pf);
    }

    g_start_time = time(NULL);
    uinput_init(); /* Optional: gracefully falls back to `input keyevent` if unavailable */

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) {
        uinput_close();
        return 1;
    }
    int one = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK); /* 127.0.0.1 ONLY */

    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(srv, 16) < 0) {
        close(srv);
        uinput_close();
        return 1;
    }

    while (!g_stop) {
        struct sockaddr_in peer;
        socklen_t peer_len = sizeof(peer);
        int client = accept(srv, (struct sockaddr *)&peer, &peer_len);
        if (client < 0) {
            if (errno == EINTR) continue;
            usleep(50 * 1000);
            continue;
        }
        /* Double-check peer is loopback */
        if (peer.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) {
            close(client);
            continue;
        }
        handle_client(client);
        close(client);
    }

    close(srv);
    uinput_close();
    unlink(pid_path);
    return 0;
}
