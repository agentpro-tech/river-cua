FROM alpine:3.20
RUN apk add --no-cache \
    gcc musl-dev linux-headers pkgconfig \
    wayland-dev wayland-protocols \
    sway grim \
    sdl2-dev sdl2 \
    libpng-dev \
    ffmpeg \
    python3 py3-numpy py3-pillow \
    font-dejavu

WORKDIR /seat
COPY wlr-virtual-pointer-unstable-v1.xml /seat/
COPY river_paint_wl.c /seat/
COPY river_uinput_seat.c /seat/
COPY seat_entry.sh /seat/

RUN wayland-scanner client-header /seat/wlr-virtual-pointer-unstable-v1.xml /seat/wlr-virtual-pointer-client-protocol.h && \
    wayland-scanner private-code /seat/wlr-virtual-pointer-unstable-v1.xml /seat/wlr-virtual-pointer-protocol.c && \
    wayland-scanner client-header /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml /seat/xdg-shell-client-protocol.h && \
    wayland-scanner private-code /usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml /seat/xdg-shell-protocol.c && \
    gcc -O2 /seat/river_paint_wl.c /seat/xdg-shell-protocol.c -I/seat -o /seat/river_paint_wl -lwayland-client -lpng -lm && \
    gcc -O2 /seat/river_uinput_seat.c /seat/wlr-virtual-pointer-protocol.c -I/seat -o /seat/river_uinput_seat -lwayland-client -lpthread -lm && \
    chmod +x /seat/seat_entry.sh

ENTRYPOINT ["/seat/seat_entry.sh"]
