// river_paint_wl.c — Pure Native Wayland GUI Paint App (wl_shm + xdg-shell + wl_pointer)
// Zero EGL/Mesa bloat (~3 MB RAM/seat). Draws ONLY from genuine Wayland wl_pointer motion/button events!
#define _GNU_SOURCE
#include <fcntl.h>
#include <linux/input-event-codes.h>
#include <math.h>
#include <png.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"

static volatile int g_quit = 0;
static void on_sig(int s) { (void)s; g_quit = 1; }

static const int CANVAS_W = 384;
static const int CANVAS_H = 320;
static const int TOOLBAR_H = 56;
static const int WIN_H = 376;

static const float BRUSH_SIZES[6] = {1.0f, 2.0f, 4.0f, 8.0f, 16.0f, 32.0f};
static const float OPACITIES[3] = {0.40f, 0.70f, 1.00f};

static uint8_t g_canvas[320 * 384 * 3];
static uint8_t *g_shm_fb = NULL;
static uint8_t cur_r = 0, cur_g = 0, cur_b = 0;
static float cur_alpha = 1.0f;
static float brush_sz = 8.0f;
static int is_drawing = 0;
static int ptr_x = 0, ptr_y = 0, last_x = 0, last_y = 0;
static int stroke_count = 0, point_count = 0, color_clicks = 0;
static int dirty = 1;

static struct wl_compositor *g_comp = NULL;
static struct wl_shm *g_shm = NULL;
static struct xdg_wm_base *g_wm_base = NULL;
static struct wl_seat *g_seat = NULL;
static struct wl_pointer *g_pointer = NULL;
static struct wl_surface *g_surf = NULL;
static struct xdg_surface *g_xdg_surf = NULL;
static struct xdg_toplevel *g_toplevel = NULL;
static struct wl_buffer *g_buf = NULL;
static int g_configured = 0;

static uint64_t now_ms(void) {
    struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)ts.tv_nsec / 1000000ull;
}

static inline void blend_px(int x, int y) {
    if (x < 0 || x >= CANVAS_W || y < 0 || y >= CANVAS_H) return;
    int idx = (y * CANVAS_W + x) * 3;
    if (cur_alpha >= 0.99f) {
        g_canvas[idx] = cur_r; g_canvas[idx + 1] = cur_g; g_canvas[idx + 2] = cur_b;
    } else {
        float a = cur_alpha, ia = 1.0f - a;
        g_canvas[idx]     = (uint8_t)(cur_r * a + g_canvas[idx] * ia);
        g_canvas[idx + 1] = (uint8_t)(cur_g * a + g_canvas[idx + 1] * ia);
        g_canvas[idx + 2] = (uint8_t)(cur_b * a + g_canvas[idx + 2] * ia);
    }
}

static void stamp_brush(int cx, int cy) {
    if (brush_sz <= 1.2f) { blend_px(cx, cy); return; }
    int r = (int)floorf(brush_sz * 0.5f), r2 = r * r;
    for (int dy = -r; dy <= r; dy++)
        for (int dx = -r; dx <= r; dx++)
            if (brush_sz <= 2.1f || dx * dx + dy * dy <= r2) blend_px(cx + dx, cy + dy);
}

static void draw_segment(int x0, int y0, int x1, int y1) {
    if (y0 == y1 && brush_sz <= 1.2f) {
        int a = x0 < x1 ? x0 : x1, b = x0 < x1 ? x1 : x0;
        for (int x = a; x <= b; x++) blend_px(x, y0);
        return;
    }
    int dx = abs(x1 - x0), dy = abs(y1 - y0);
    int steps = dx > dy ? dx : dy;
    if (steps == 0) { stamp_brush(x0, y0); return; }
    for (int i = 0; i <= steps; i++)
        stamp_brush(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps);
}

static int handle_toolbar(int x, int y) {
    if (y >= TOOLBAR_H) return 0;
    if (y >= 4 && y <= 26) {
        if (x >= 6 && x <= 110) { float v = (x - 8.0f) / 100.0f; cur_r = (uint8_t)lroundf((v < 0 ? 0 : v > 1 ? 1 : v) * 255.0f); color_clicks++; return 1; }
        if (x >= 114 && x <= 218) { float v = (x - 116.0f) / 100.0f; cur_g = (uint8_t)lroundf((v < 0 ? 0 : v > 1 ? 1 : v) * 255.0f); color_clicks++; return 1; }
        if (x >= 222 && x <= 326) { float v = (x - 224.0f) / 100.0f; cur_b = (uint8_t)lroundf((v < 0 ? 0 : v > 1 ? 1 : v) * 255.0f); color_clicks++; return 1; }
    }
    if (y >= 28 && y <= 52) {
        for (int i = 0; i < 6; i++) if (x >= 8 + i * 40 && x <= 44 + i * 40) { brush_sz = BRUSH_SIZES[i]; return 1; }
        for (int i = 0; i < 3; i++) if (x >= 254 + i * 42 && x <= 292 + i * 42) { cur_alpha = OPACITIES[i]; return 1; }
    }
    return 1;
}

static void fill_rect(int rx, int ry, int rw, int rh, uint8_t r, uint8_t g, uint8_t b) {
    for (int y = ry; y < ry + rh && y < WIN_H; y++) {
        if (y < 0) continue;
        for (int x = rx; x < rx + rw && x < CANVAS_W; x++) {
            if (x < 0) continue;
            int o = (y * CANVAS_W + x) * 4;
            g_shm_fb[o] = b; g_shm_fb[o + 1] = g; g_shm_fb[o + 2] = r; g_shm_fb[o + 3] = 255;
        }
    }
}

static void render_to_shm(void) {
    if (!g_shm_fb) return;
    fill_rect(0, 0, CANVAS_W, TOOLBAR_H, 28, 31, 38);
    fill_rect(8, 6, 100, 18, 55, 55, 62); fill_rect(8, 6, (int)(cur_r * 100 / 255), 18, 240, 55, 55);
    fill_rect(116, 6, 100, 18, 55, 55, 62); fill_rect(116, 6, (int)(cur_g * 100 / 255), 18, 55, 220, 80);
    fill_rect(224, 6, 100, 18, 55, 55, 62); fill_rect(224, 6, (int)(cur_b * 100 / 255), 18, 55, 120, 250);
    fill_rect(332, 6, 42, 18, cur_r, cur_g, cur_b);
    for (int i = 0; i < 6; i++) {
        int a = fabsf(brush_sz - BRUSH_SIZES[i]) < 0.1f;
        fill_rect(8 + i * 40, 30, 36, 20, a ? 40 : 64, a ? 140 : 66, a ? 245 : 74);
    }
    for (int i = 0; i < 3; i++) {
        int a = fabsf(cur_alpha - OPACITIES[i]) < 0.05f;
        fill_rect(254 + i * 42, 30, 38, 20, a ? 42 : 64, a ? 185 : 66, a ? 115 : 74);
    }
    for (int y = 0; y < CANVAS_H; y++) {
        uint8_t *dst = &g_shm_fb[((y + TOOLBAR_H) * CANVAS_W) * 4];
        uint8_t *src = &g_canvas[y * CANVAS_W * 3];
        for (int x = 0; x < CANVAS_W; x++) {
            dst[x * 4 + 0] = src[x * 3 + 2];
            dst[x * 4 + 1] = src[x * 3 + 1];
            dst[x * 4 + 2] = src[x * 3 + 0];
            dst[x * 4 + 3] = 255;
        }
    }
}

static void save_png(const char *path, const uint8_t *rgb, int w, int h) {
    FILE *fp = fopen(path, "wb");
    if (!fp) return;
    png_structp png = png_create_write_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, NULL);
    png_infop info = png_create_info_struct(png);
    if (setjmp(png_jmpbuf(png))) { fclose(fp); return; }
    png_init_io(png, fp);
    png_set_IHDR(png, info, w, h, 8, PNG_COLOR_TYPE_RGB, PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
    png_write_info(png, info);
    for (int y = 0; y < h; y++) png_write_row(png, (png_bytep)(rgb + y * w * 3));
    png_write_end(png, NULL);
    png_destroy_write_struct(&png, &info);
    fclose(fp);
}

// --- Native Wayland wl_pointer listener ---
static void ptr_enter(void *d, struct wl_pointer *p, uint32_t s, struct wl_surface *sf, wl_fixed_t sx, wl_fixed_t sy) {
    (void)d; (void)p; (void)s; (void)sf;
    ptr_x = wl_fixed_to_int(sx); ptr_y = wl_fixed_to_int(sy);
}
static void ptr_leave(void *d, struct wl_pointer *p, uint32_t s, struct wl_surface *sf) { (void)d;(void)p;(void)s;(void)sf; }
static void ptr_motion(void *d, struct wl_pointer *p, uint32_t t, wl_fixed_t sx, wl_fixed_t sy) {
    (void)d; (void)p; (void)t;
    ptr_x = wl_fixed_to_int(sx); ptr_y = wl_fixed_to_int(sy);
    if (is_drawing && ptr_y >= TOOLBAR_H) {
        int cy = ptr_y - TOOLBAR_H;
        draw_segment(last_x, last_y, ptr_x, cy);
        last_x = ptr_x; last_y = cy; point_count++; dirty = 1;
    }
}
static void ptr_button(void *d, struct wl_pointer *p, uint32_t s, uint32_t t, uint32_t btn, uint32_t state) {
    (void)d; (void)p; (void)s; (void)t;
    if (btn != BTN_LEFT) return;
    if (state == WL_POINTER_BUTTON_STATE_PRESSED) {
        if (handle_toolbar(ptr_x, ptr_y)) { is_drawing = 0; dirty = 1; }
        else {
            is_drawing = 1;
            last_x = ptr_x; last_y = ptr_y - TOOLBAR_H;
            stroke_count++; point_count++;
            stamp_brush(last_x, last_y);
            dirty = 1;
        }
    } else if (state == WL_POINTER_BUTTON_STATE_RELEASED) {
        if (is_drawing) {
            if (ptr_y >= TOOLBAR_H) {
                int cy = ptr_y - TOOLBAR_H;
                if (ptr_x != last_x || cy != last_y) { draw_segment(last_x, last_y, ptr_x, cy); point_count++; }
            }
            is_drawing = 0; dirty = 1;
        }
    }
}
static void ptr_axis(void *d, struct wl_pointer *p, uint32_t t, uint32_t a, wl_fixed_t v) { (void)d;(void)p;(void)t;(void)a;(void)v; }
static void ptr_frame(void *d, struct wl_pointer *p) { (void)d;(void)p; }
static void ptr_axis_source(void *d, struct wl_pointer *p, uint32_t s) { (void)d;(void)p;(void)s; }
static void ptr_axis_stop(void *d, struct wl_pointer *p, uint32_t t, uint32_t a) { (void)d;(void)p;(void)t;(void)a; }
static void ptr_axis_discrete(void *d, struct wl_pointer *p, uint32_t a, int32_t v) { (void)d;(void)p;(void)a;(void)v; }
static const struct wl_pointer_listener ptr_listener = {
    ptr_enter, ptr_leave, ptr_motion, ptr_button, ptr_axis, ptr_frame, ptr_axis_source, ptr_axis_stop, ptr_axis_discrete
};

static void seat_caps(void *d, struct wl_seat *seat, uint32_t caps) {
    (void)d;
    if ((caps & WL_SEAT_CAPABILITY_POINTER) && !g_pointer) {
        g_pointer = wl_seat_get_pointer(seat);
        wl_pointer_add_listener(g_pointer, &ptr_listener, NULL);
    }
}
static void seat_name(void *d, struct wl_seat *seat, const char *name) { (void)d;(void)seat;(void)name; }
static const struct wl_seat_listener seat_listener = { seat_caps, seat_name };

static void wm_ping(void *d, struct xdg_wm_base *wm, uint32_t s) { (void)d; xdg_wm_base_pong(wm, s); }
static const struct xdg_wm_base_listener wm_listener = { wm_ping };

static void xdg_surf_cfg(void *d, struct xdg_surface *xs, uint32_t s) {
    (void)d;
    xdg_surface_ack_configure(xs, s);
    g_configured = 1;
}
static const struct xdg_surface_listener xdg_surf_listener = { xdg_surf_cfg };

static void tl_cfg(void *d, struct xdg_toplevel *tl, int32_t w, int32_t h, struct wl_array *st) { (void)d;(void)tl;(void)w;(void)h;(void)st; }
static void tl_close(void *d, struct xdg_toplevel *tl) { (void)d;(void)tl; g_quit = 1; }
static const struct xdg_toplevel_listener tl_listener = { tl_cfg, tl_close };

static void reg_global(void *d, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver) {
    (void)d;
    if (!strcmp(iface, wl_compositor_interface.name)) g_comp = wl_registry_bind(reg, name, &wl_compositor_interface, ver < 4 ? ver : 4);
    else if (!strcmp(iface, wl_shm_interface.name)) g_shm = wl_registry_bind(reg, name, &wl_shm_interface, 1);
    else if (!strcmp(iface, xdg_wm_base_interface.name)) {
        g_wm_base = wl_registry_bind(reg, name, &xdg_wm_base_interface, 1);
        xdg_wm_base_add_listener(g_wm_base, &wm_listener, NULL);
    } else if (!strcmp(iface, wl_seat_interface.name)) {
        g_seat = wl_registry_bind(reg, name, &wl_seat_interface, ver < 5 ? ver : 5);
        wl_seat_add_listener(g_seat, &seat_listener, NULL);
    }
}
static void reg_rem(void *d, struct wl_registry *reg, uint32_t name) { (void)d;(void)reg;(void)name; }
static const struct wl_registry_listener reg_listener = { reg_global, reg_rem };

static void commit_frame(void) {
    render_to_shm();
    wl_surface_attach(g_surf, g_buf, 0, 0);
    wl_surface_damage_buffer(g_surf, 0, 0, CANVAS_W, WIN_H);
    wl_surface_commit(g_surf);
    dirty = 0;
}

int main(int argc, char **argv) {
    const char *out_png = argc > 1 ? argv[1] : "/work/painted.png";
    const char *frames_dir = (argc > 2 && argv[2][0]) ? argv[2] : NULL;
    const char *stats_json = argc > 3 ? argv[3] : "/work/stats.json";

    signal(SIGTERM, on_sig); signal(SIGINT, on_sig);
    memset(g_canvas, 250, sizeof(g_canvas));

    struct wl_display *dpy = wl_display_connect(NULL);
    if (!dpy) { fprintf(stderr, "wl_display_connect failed\n"); return 2; }
    struct wl_registry *reg = wl_display_get_registry(dpy);
    wl_registry_add_listener(reg, &reg_listener, NULL);
    wl_display_roundtrip(dpy);
    wl_display_roundtrip(dpy);
    if (!g_comp || !g_shm || !g_wm_base) { fprintf(stderr, "missing Wayland globals\n"); return 3; }

    // Create wl_shm backing buffer (384 x 376 x 4 bytes)
    size_t sz = (size_t)CANVAS_W * WIN_H * 4;
    char tmpl[] = "/tmp/river-wl-shm-XXXXXX";
    int fd = mkstemp(tmpl);
    unlink(tmpl);
    if (ftruncate(fd, (off_t)sz) < 0) return 4;
    g_shm_fb = mmap(NULL, sz, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    struct wl_shm_pool *pool = wl_shm_create_pool(g_shm, fd, (int32_t)sz);
    g_buf = wl_shm_pool_create_buffer(pool, 0, CANVAS_W, WIN_H, CANVAS_W * 4, WL_SHM_FORMAT_XRGB8888);
    wl_shm_pool_destroy(pool);
    close(fd);

    g_surf = wl_compositor_create_surface(g_comp);
    g_xdg_surf = xdg_wm_base_get_xdg_surface(g_wm_base, g_surf);
    xdg_surface_add_listener(g_xdg_surf, &xdg_surf_listener, NULL);
    g_toplevel = xdg_surface_get_toplevel(g_xdg_surf);
    xdg_toplevel_add_listener(g_toplevel, &tl_listener, NULL);
    xdg_toplevel_set_title(g_toplevel, "RiverPaint-WL");
    xdg_toplevel_set_app_id(g_toplevel, "river-paint-wl");
    wl_surface_commit(g_surf);

    while (!g_configured && !g_quit) wl_display_dispatch(dpy);
    commit_frame();
    wl_display_roundtrip(dpy);

    printf("READY_WL driver=wayland shm=%dx%d\n", CANVAS_W, WIN_H);
    fflush(stdout);

    int wl_fd = wl_display_get_fd(dpy);
    uint64_t last_commit = now_ms(), last_snap = last_commit;
    int snap_idx = 0;

    while (!g_quit) {
        while (wl_display_prepare_read(dpy) != 0) wl_display_dispatch_pending(dpy);
        wl_display_flush(dpy);
        struct pollfd pfd = { .fd = wl_fd, .events = POLLIN };
        if (poll(&pfd, 1, 16) > 0) wl_display_read_events(dpy);
        else wl_display_cancel_read(dpy);
        wl_display_dispatch_pending(dpy);

        uint64_t now = now_ms();
        if (dirty && now - last_commit >= 30) {
            commit_frame();
            wl_display_flush(dpy);
            last_commit = now;
        }
        if (frames_dir && now - last_snap >= 45 && snap_idx < 140) {
            // Fast 0.08ms raw RGB dump (never blocks Wayland event loop like libpng!)
            static uint8_t win_rgb[376 * 384 * 3];
            render_to_shm();
            for (int i = 0; i < CANVAS_W * WIN_H; i++) {
                win_rgb[i * 3 + 0] = g_shm_fb[i * 4 + 2];
                win_rgb[i * 3 + 1] = g_shm_fb[i * 4 + 1];
                win_rgb[i * 3 + 2] = g_shm_fb[i * 4 + 0];
            }
            char fp[512];
            snprintf(fp, sizeof(fp), "%s/f_%04d.rgb", frames_dir, snap_idx++);
            FILE *rf = fopen(fp, "wb");
            if (rf) { fwrite(win_rgb, 1, sizeof(win_rgb), rf); fclose(rf); }
            last_snap = now;
        }
    }

    commit_frame();
    wl_display_roundtrip(dpy);
    save_png(out_png, g_canvas, CANVAS_W, CANVAS_H);
    if (frames_dir) {
        static uint8_t win_rgb[376 * 384 * 3];
        render_to_shm();
        for (int i = 0; i < CANVAS_W * WIN_H; i++) {
            win_rgb[i * 3 + 0] = g_shm_fb[i * 4 + 2];
            win_rgb[i * 3 + 1] = g_shm_fb[i * 4 + 1];
            win_rgb[i * 3 + 2] = g_shm_fb[i * 4 + 0];
        }
        char fp[512];
        snprintf(fp, sizeof(fp), "%s/f_%04d.rgb", frames_dir, snap_idx++);
        FILE *rf = fopen(fp, "wb");
        if (rf) { fwrite(win_rgb, 1, sizeof(win_rgb), rf); fclose(rf); }
    }
    FILE *sf = fopen(stats_json, "w");
    if (sf) {
        fprintf(sf, "{\"strokes\":%d,\"pts\":%d,\"color_clicks\":%d,\"snaps\":%d,\"driver\":\"wayland\"}\n",
                stroke_count, point_count, color_clicks, snap_idx);
        fclose(sf);
    }
    wl_display_disconnect(dpy);
    return 0;
}
