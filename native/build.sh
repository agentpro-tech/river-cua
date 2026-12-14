#!/bin/sh
# RIVER CUA 4.5 — Universal macOS Native Engine Builder
# Compiles:
#   - river-ax (Accessibility + Background Input)
#   - river-core-v2 (SkyLight + Metal + SCStream + Vision OCR + Live AX Shadow Tree)
#   - river-vdisplay (Optional CGVirtualDisplay headless workspace isolation)
# Adapts automatically to Apple Silicon (arm64) or Intel (x86_64) and the local Xcode/CLT SDK.
set -e

if [ "$(uname -s)" != "Darwin" ]; then
  echo "river-cua: native macOS Swift engines skipped on $(uname -s)."
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "river-cua: swiftc not found. Install Xcode Command Line Tools with: xcode-select --install" >&2
  exit 1
fi

DIR="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$DIR/build"

ARCH="$(uname -m)"
SDK="$(xcrun --show-sdk-path 2>/dev/null || true)"
SDK_FLAGS=""
if [ -n "$SDK" ]; then
  SDK_FLAGS="-sdk $SDK"
fi

echo "Building river-ax ($ARCH)..."
# shellcheck disable=SC2086
swiftc -O $SDK_FLAGS "$DIR/river-ax.swift" -o "$DIR/build/river-ax.new"
mv -f "$DIR/build/river-ax.new" "$DIR/build/river-ax"
chmod +x "$DIR/build/river-ax"
echo "  -> $DIR/build/river-ax"

echo "Building river-core-v2 ($ARCH)..."
# shellcheck disable=SC2086
swiftc -O $SDK_FLAGS \
  "$DIR/river-core-v2.swift" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework AVFoundation \
  -framework CoreGraphics \
  -framework CoreMedia \
  -framework CoreVideo \
  -framework Metal \
  -framework QuartzCore \
  -framework ScreenCaptureKit \
  -framework Vision \
  -o "$DIR/build/river-core-v2.new"
mv -f "$DIR/build/river-core-v2.new" "$DIR/build/river-core-v2"
chmod +x "$DIR/build/river-core-v2"
echo "  -> $DIR/build/river-core-v2"

if [ -f "$DIR/river-vdisplay.m" ] && command -v clang >/dev/null 2>&1; then
  echo "Building river-vdisplay ($ARCH, optional CGVirtualDisplay)..."
  if clang -O2 -fobjc-arc -framework Foundation -framework CoreGraphics \
      "$DIR/river-vdisplay.m" -o "$DIR/build/river-vdisplay.new" 2>/dev/null; then
    mv -f "$DIR/build/river-vdisplay.new" "$DIR/build/river-vdisplay"
    chmod +x "$DIR/build/river-vdisplay"
    echo "  -> $DIR/build/river-vdisplay"
  else
    rm -f "$DIR/build/river-vdisplay.new"
    echo "  (skipped optional river-vdisplay: clang/SDK build unavailable)" >&2
  fi
fi

echo "RIVER CUA 4.5.0 native macOS engines built successfully."
