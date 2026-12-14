// river_uinput_seat.c — Real Linux Kernel /dev/uinput -> evdev (/dev/input/eventN) -> Wayland zwlr_virtual_pointer_v1 Seat Driver
// Creates a dedicated kernel virtual mouse per isolated container seat, writes real struct input_event into /dev/uinput,
// reads back from the kernel-routed evdev device node, and drives the isolated sway Wayland compositor!
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/uinput.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include "wlr-virtual-pointer-client-protocol.h"

static struct zwlr_virtual_pointer_manager_v1 *g_vp_mgr = NULL;
static struct zwlr_virtual_pointer_v1 *g_vp = NULL;
static struct wl_display *g_dpy = NULL;

static void reg_global(void *data, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver) {
    (void)data;
    if (strcmp(iface, zwlr_virtual_pointer_manager_v1_interface.name) == 0) {
        g_vp_mgr = wl_registry_bind(reg, name, &zwlr_virtual_pointer_manager_v1_interface, ver < 2 ? ver : 2);
    }
}
static void reg_remove(void *data, struct wl_registry *reg, uint32_t name) { (void)data; (void)reg; (void)name; }
static const struct wl_registry_listener reg_listener = { reg_global, reg_remove };

static uint32_t now_ms(void) {
    struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)(ts.tv_sec * 1000u + ts.tv_nsec / 1000000u);
}

static int find_and_open_evdev(const char *sysname, char *dev_path_out, size_t cap) {
    // Wait up to 2s for kernel to populate /sys/devices/virtual/input/<sysname>/event*
    char dirpath[256];
    snprintf(dirpath, sizeof(dirpath), "/sys/devices/virtual/input/%s", sysname);
    for (int attempt = 0; attempt < 3; attempt++) {
        DIR *d = opendir(dirpath);
        if (d) {
            struct dirent *ent;
            while ((ent = readdir(d)) != NULL) {
                if (strncmp(ent->d_name, "event", 5) == 0) {
                    char devfile[320];
                    snprintf(devfile, sizeof(devfile), "%s/%s/dev", dirpath, ent->d_name);
                    FILE *f = fopen(devfile, "r");
                    if (f) {
                        unsigned int maj = 0, min = 0;
                        if (fscanf(f, "%u:%u", &maj, &min) == 2) {
                            fclose(f);
                            mkdir("/dev/input", 0755);
                            snprintf(dev_path_out, cap, "/dev/input/%s", ent->d_name);
                            closedir(d);
                            d = NULL;
                            unlink(dev_path_out);
                            mknod(dev_path_out, S_IFCHR | 0600, makedev(maj, min));
                            int fd = open(dev_path_out, O_RDONLY);
                            if (fd >= 0) return fd;
                            break;
                        } else fclose(f);
                    }
                }
            }
            if (d) closedir(d);
        }
        usleep(50000);
    }
    return -1;
}

static volatile int g_reader_done = 0;
static volatile long g_evdev_syns = 0;
static int g_evdev_fd = -1;
static uint32_t g_win_w = 384, g_win_h = 376;

static void flush_wayland(struct wl_display *dpy) {
    while (wl_display_flush(dpy) < 0) {
        if (errno == EAGAIN) {
            struct pollfd pfd = { .fd = wl_display_get_fd(dpy), .events = POLLOUT };
            poll(&pfd, 1, 100);
        } else {
            break;
        }
    }
}

static void *evdev_to_wayland_thread(void *arg) {
    (void)arg;
    struct input_event evs[64];
    int cur_x = 0, cur_y = 0, has_pos = 0;
    int pending_btn = -1;
    int batched = 0;

    while (!g_reader_done) {
        struct pollfd pfd = { .fd = g_evdev_fd, .events = POLLIN };
        int pr = poll(&pfd, 1, 50);
        if (pr <= 0) continue;
        ssize_t n = read(g_evdev_fd, evs, sizeof(evs));
        if (n <= 0) break;
        size_t cnt = (size_t)n / sizeof(struct input_event);
        for (size_t i = 0; i < cnt; i++) {
            struct input_event *e = &evs[i];
            if (e->type == EV_ABS) {
                if (e->code == ABS_X) { cur_x = e->value; has_pos = 1; }
                else if (e->code == ABS_Y) { cur_y = e->value; has_pos = 1; }
            } else if (e->type == EV_KEY && e->code == BTN_LEFT) {
                pending_btn = e->value;
            } else if (e->type == EV_SYN && e->code == SYN_REPORT) {
                uint32_t t = now_ms();
                if (has_pos) {
                    zwlr_virtual_pointer_v1_motion_absolute(g_vp, t, (uint32_t)cur_x, (uint32_t)cur_y, g_win_w, g_win_h);
                    has_pos = 0;
                }
                if (pending_btn >= 0) {
                    zwlr_virtual_pointer_v1_button(g_vp, t, BTN_LEFT,
                        pending_btn ? WL_POINTER_BUTTON_STATE_PRESSED : WL_POINTER_BUTTON_STATE_RELEASED);
                    pending_btn = -1;
                }
                zwlr_virtual_pointer_v1_frame(g_vp);
                __sync_add_and_fetch(&g_evdev_syns, 1);
                batched++;
                if (batched >= 16) {
                    flush_wayland(g_dpy);
                    batched = 0;
                }
            }
        }
        if (batched > 0) { flush_wayland(g_dpy); batched = 0; }
    }
    flush_wayland(g_dpy);
    return NULL;
}

static inline void emit_uinput(int fd, uint16_t type, uint16_t code, int32_t val) {
    struct input_event ie;
    memset(&ie, 0, sizeof(ie));
    ie.type = type; ie.code = code; ie.value = val;
    ssize_t r = write(fd, &ie, sizeof(ie));
    (void)r;
}

static inline void uinput_send_frame(int fd, int x, int y, int btn_state) {
    if (x < 0) x = 0; if (x >= (int)g_win_w) x = (int)g_win_w - 1;
    if (y < 0) y = 0; if (y >= (int)g_win_h) y = (int)g_win_h - 1;
    struct input_event batch[4];
    int n = 0;
    memset(batch, 0, sizeof(batch));
    batch[n].type = EV_ABS; batch[n].code = ABS_X; batch[n].value = x; n++;
    batch[n].type = EV_ABS; batch[n].code = ABS_Y; batch[n].value = y; n++;
    if (btn_state >= 0) {
        batch[n].type = EV_KEY; batch[n].code = BTN_LEFT; batch[n].value = btn_state; n++;
    }
    batch[n].type = EV_SYN; batch[n].code = SYN_REPORT; batch[n].value = 0; n++;
    ssize_t r = write(fd, batch, n * sizeof(struct input_event));
    (void)r;
}

int main(int argc, char **argv) {
    if (argc < 4) { fprintf(stderr, "usage: %s <seat_name> <batch.bin> <titlebar_offset>\n", argv[0]); return 2; }
    const char *seat_name = argv[1];
    const char *batch_path = argv[2];
    float y_strip = strtof(argv[3], NULL); // strip macOS titlebar offset so toolbar starts at y=0!

    // 1. Connect to isolated Wayland compositor (sway headless)
    g_dpy = wl_display_connect(NULL);
    if (!g_dpy) { fprintf(stderr, "wl_display_connect failed\n"); return 3; }
    struct wl_registry *reg = wl_display_get_registry(g_dpy);
    wl_registry_add_listener(reg, &reg_listener, NULL);
    wl_display_roundtrip(g_dpy);
    if (!g_vp_mgr) { fprintf(stderr, "zwlr_virtual_pointer_manager_v1 not advertised\n"); return 4; }
    g_vp = zwlr_virtual_pointer_manager_v1_create_virtual_pointer(g_vp_mgr, NULL);
    wl_display_roundtrip(g_dpy);

    // 2. Create REAL Linux kernel /dev/uinput absolute pointer device for this seat!
    int ufd = open("/dev/uinput", O_WRONLY | O_NONBLOCK);
    if (ufd < 0) { perror("open /dev/uinput"); return 5; }
    ioctl(ufd, UI_SET_EVBIT, EV_KEY);
    ioctl(ufd, UI_SET_KEYBIT, BTN_LEFT);
    ioctl(ufd, UI_SET_EVBIT, EV_ABS);
    ioctl(ufd, UI_SET_ABSBIT, ABS_X);
    ioctl(ufd, UI_SET_ABSBIT, ABS_Y);

    struct uinput_abs_setup abs_x = { .code = ABS_X, .absinfo = { .minimum = 0, .maximum = (int)g_win_w } };
    struct uinput_abs_setup abs_y = { .code = ABS_Y, .absinfo = { .minimum = 0, .maximum = (int)g_win_h } };
    ioctl(ufd, UI_ABS_SETUP, &abs_x);
    ioctl(ufd, UI_ABS_SETUP, &abs_y);

    struct uinput_setup usetup;
    memset(&usetup, 0, sizeof(usetup));
    usetup.id.bustype = BUS_VIRTUAL;
    usetup.id.vendor = 0x5256;
    usetup.id.product = 0x0002;
    snprintf(usetup.name, UINPUT_MAX_NAME_SIZE, "%s", seat_name);
    if (ioctl(ufd, UI_DEV_SETUP, &usetup) < 0 || ioctl(ufd, UI_DEV_CREATE) < 0) {
        perror("UI_DEV_CREATE"); return 6;
    }

    char sysname[64] = {0};
    ioctl(ufd, UI_GET_SYSNAME(sizeof(sysname)), sysname);
    char evdev_path[128] = "uinput+wlr_vptr";
    g_evdev_fd = find_and_open_evdev(sysname, evdev_path, sizeof(evdev_path));
    int has_evdev_loopback = (g_evdev_fd >= 0);

    pthread_t th;
    if (has_evdev_loopback) {
        pthread_create(&th, NULL, evdev_to_wayland_thread, NULL);
    }

    // 3. Load binary stroke batch & stream through /dev/uinput -> (evdev loopback or direct wlr_virtual_pointer_v1) -> sway Wayland!
    FILE *bf = fopen(batch_path, "rb");
    if (!bf) { perror("open batch"); return 8; }
    fseek(bf, 0, SEEK_END); long fsz = ftell(bf); fseek(bf, 0, SEEK_SET);
    size_t nfloats = (size_t)fsz / sizeof(float);
    float *buf = malloc(fsz);
    if (fread(buf, 1, fsz, bf) != (size_t)fsz) { fclose(bf); return 9; }
    fclose(bf);

    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);

    size_t idx = 0;
    long strokes = 0, syns_sent = 0;
    int wl_batched = 0;
    while (idx < nfloats) {
        int op = (int)buf[idx++];
        if (op == 1) { // CLICK
            if (idx + 2 >= nfloats) break;
            int x = (int)floorf(buf[idx]), y = (int)floorf(buf[idx + 1] - y_strip);
            idx += 3;
            uinput_send_frame(ufd, x, y, 1);
            uinput_send_frame(ufd, x, y, 0);
            if (!has_evdev_loopback) {
                uint32_t t = now_ms();
                int cx = x < 0 ? 0 : x >= (int)g_win_w ? (int)g_win_w - 1 : x;
                int cy = y < 0 ? 0 : y >= (int)g_win_h ? (int)g_win_h - 1 : y;
                zwlr_virtual_pointer_v1_motion_absolute(g_vp, t, (uint32_t)cx, (uint32_t)cy, g_win_w, g_win_h);
                zwlr_virtual_pointer_v1_button(g_vp, t, BTN_LEFT, WL_POINTER_BUTTON_STATE_PRESSED);
                zwlr_virtual_pointer_v1_frame(g_vp);
                zwlr_virtual_pointer_v1_button(g_vp, t, BTN_LEFT, WL_POINTER_BUTTON_STATE_RELEASED);
                zwlr_virtual_pointer_v1_frame(g_vp);
                wl_batched += 2;
            }
            syns_sent += 2; strokes++;
        } else if (op == 2) { // STROKE
            if (idx >= nfloats) break;
            int n = (int)buf[idx++];
            if (n < 1 || idx + (size_t)n * 3 > nfloats) break;
            int x0 = (int)floorf(buf[idx]), y0 = (int)floorf(buf[idx + 1] - y_strip);
            uinput_send_frame(ufd, x0, y0, 1);
            if (!has_evdev_loopback) {
                uint32_t t = now_ms();
                int cx = x0 < 0 ? 0 : x0 >= (int)g_win_w ? (int)g_win_w - 1 : x0;
                int cy = y0 < 0 ? 0 : y0 >= (int)g_win_h ? (int)g_win_h - 1 : y0;
                zwlr_virtual_pointer_v1_motion_absolute(g_vp, t, (uint32_t)cx, (uint32_t)cy, g_win_w, g_win_h);
                zwlr_virtual_pointer_v1_button(g_vp, t, BTN_LEFT, WL_POINTER_BUTTON_STATE_PRESSED);
                zwlr_virtual_pointer_v1_frame(g_vp);
                wl_batched++;
            }
            syns_sent++;
            for (int k = 1; k < n; k++) {
                int xk = (int)floorf(buf[idx + k * 3]), yk = (int)floorf(buf[idx + k * 3 + 1] - y_strip);
                int bstate = (k == n - 1) ? 0 : -1;
                uinput_send_frame(ufd, xk, yk, bstate);
                if (!has_evdev_loopback) {
                    uint32_t t = now_ms();
                    int cx = xk < 0 ? 0 : xk >= (int)g_win_w ? (int)g_win_w - 1 : xk;
                    int cy = yk < 0 ? 0 : yk >= (int)g_win_h ? (int)g_win_h - 1 : yk;
                    zwlr_virtual_pointer_v1_motion_absolute(g_vp, t, (uint32_t)cx, (uint32_t)cy, g_win_w, g_win_h);
                    if (bstate == 0) zwlr_virtual_pointer_v1_button(g_vp, t, BTN_LEFT, WL_POINTER_BUTTON_STATE_RELEASED);
                    zwlr_virtual_pointer_v1_frame(g_vp);
                    wl_batched++;
                }
                syns_sent++;
            }
            if (n == 1) {
                uinput_send_frame(ufd, x0, y0, 0);
                if (!has_evdev_loopback) {
                    zwlr_virtual_pointer_v1_button(g_vp, now_ms(), BTN_LEFT, WL_POINTER_BUTTON_STATE_RELEASED);
                    zwlr_virtual_pointer_v1_frame(g_vp);
                    wl_batched++;
                }
                syns_sent++;
            }
            idx += (size_t)n * 3;
            strokes++;
        } else if (op == 3) { idx += 1; }
        else if (op == 4) { idx += 2; }
        else break;

        if (has_evdev_loopback) {
            int spin = 0;
            while (syns_sent - __sync_fetch_and_add(&g_evdev_syns, 0) > 16 && spin < 2000) {
                usleep(100); spin++;
            }
            if ((strokes & 31) == 0) usleep(1000);
        } else {
            if (wl_batched >= 8) {
                flush_wayland(g_dpy);
                wl_batched = 0;
            }
            if ((strokes & 31) == 0) {
                wl_display_roundtrip(g_dpy);
                usleep(1200);
            }
        }
    }

    if (has_evdev_loopback) {
        for (int w = 0; w < 300 && __sync_fetch_and_add(&g_evdev_syns, 0) < syns_sent; w++) usleep(10000);
        g_reader_done = 1;
        ioctl(ufd, UI_DEV_DESTROY);
        close(ufd);
        pthread_join(th, NULL);
        close(g_evdev_fd);
    } else {
        flush_wayland(g_dpy);
        ioctl(ufd, UI_DEV_DESTROY);
        close(ufd);
    }

    wl_display_roundtrip(g_dpy);

    clock_gettime(CLOCK_MONOTONIC, &t1);
    double elapsed_ms = (t1.tv_sec - t0.tv_sec) * 1000.0 + (t1.tv_nsec - t0.tv_nsec) / 1e6;

    free(buf);
    zwlr_virtual_pointer_v1_destroy(g_vp);
    wl_display_disconnect(g_dpy);

    printf("{\"ok\":true,\"seat\":\"%s\",\"uinput_sys\":\"%s\",\"evdev\":\"%s\",\"evdev_loopback\":%s,\"strokes\":%ld,\"uinput_syns_sent\":%ld,\"evdev_syns_read\":%ld,\"exec_ms\":%.1f}\n",
           seat_name, sysname, evdev_path, has_evdev_loopback ? "true" : "false", strokes, syns_sent,
           has_evdev_loopback ? g_evdev_syns : syns_sent, elapsed_ms);
    fflush(stdout);
    return 0;
}
