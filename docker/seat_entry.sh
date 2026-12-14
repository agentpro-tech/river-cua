#!/bin/sh
set -e
SEAT_ID="${SEAT_ID:-01}"
BATCH_PATH="${BATCH_PATH:-/work/batch_00.bin}"
OUT_PNG="${OUT_PNG:-/work/painted_00.png}"
FRAMES_DIR="${FRAMES_DIR:-/work/frames_00}"
STATS_JSON="${STATS_JSON:-/work/stats_00.json}"
DRIVER_JSON="${DRIVER_JSON:-/work/driver_00.json}"

mkdir -p /tmp/xdg "$FRAMES_DIR"
chmod 700 /tmp/xdg
export XDG_RUNTIME_DIR=/tmp/xdg
export WLR_BACKENDS=headless
export WLR_LIBINPUT_NO_DEVICES=1
export WLR_RENDERER=pixman
export SWAYSOCK=/tmp/xdg/sway.sock

cat > /tmp/sway.conf <<'CONF'
output HEADLESS-1 resolution 384x376
default_border none
default_floating_border none
for_window [app_id=".*"] border none
CONF

sway -c /tmp/sway.conf >/tmp/sway.log 2>&1 &
SWAY_PID=$!

# Wait for isolated Wayland socket
for i in $(seq 1 50); do
  WD=$(ls /tmp/xdg/wayland-* 2>/dev/null | head -n 1 || true)
  if [ -n "$WD" ]; then break; fi
  sleep 0.1
done
export WAYLAND_DISPLAY=$(basename "$WD")

# Launch authentic Wayland GUI paint client inside this container's sway compositor
/seat/river_paint_wl "$OUT_PNG" "$FRAMES_DIR" "$STATS_JSON" >/tmp/paint.log 2>&1 &
PAINT_PID=$!

for i in $(seq 1 50); do
  if grep -q "READY_WL" /tmp/paint.log 2>/dev/null; then break; fi
  sleep 0.1
done

# Drive the Wayland paint app through REAL Linux kernel /dev/uinput -> evdev -> zwlr_virtual_pointer_v1!
/seat/river_uinput_seat "river-seat-$SEAT_ID" "$BATCH_PATH" 32 > "$DRIVER_JSON"

# Let Wayland compositor + river_paint_wl drain 100% of buffered pointer events & commit final wl_shm frame
sleep 1.0
grim "/work/grim_seat_${SEAT_ID}.png" 2>/dev/null || true

kill -TERM "$PAINT_PID" 2>/dev/null || true
wait "$PAINT_PID" 2>/dev/null || true
kill -TERM "$SWAY_PID" 2>/dev/null || true
wait "$SWAY_PID" 2>/dev/null || true
cat "$DRIVER_JSON"
