// RIVER CUA v2 — river-core-v2.swift
// Multi-threaded Per-Window Actor Pool · Zero-usleep mach_wait_until · Binary stroke_batch
// SkyLight bgPointerPost · Zero-Copy SCStream->CVMetalTextureCache->Metal · Live AX Shadow Tree (<2ms) · System 0 Reflex Engine
import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import Metal
import ScreenCaptureKit
import Vision

// MARK: - Precision Timing (Zero usleep!)
private var timebaseInfo: mach_timebase_info_data_t = {
  var info = mach_timebase_info_data_t()
  mach_timebase_info(&info)
  return info
}()

@inline(__always)
func nowNanos() -> UInt64 {
  let t = mach_absolute_time()
  return (t &* UInt64(timebaseInfo.numer)) / UInt64(timebaseInfo.denom)
}

@inline(__always)
func machWaitMicros(_ us: UInt64) {
  if us == 0 { return }
  let ns = us &* 1_000
  let ticks = (ns &* UInt64(timebaseInfo.denom)) / UInt64(timebaseInfo.numer)
  mach_wait_until(mach_absolute_time() &+ ticks)
}

// MARK: - SkyLight Private SPI (Per-Window Background Event Injection)
typealias SkyPostFn = @convention(c) (pid_t, CGEvent) -> Void
typealias SkyLocFn = @convention(c) (CGEvent, CGPoint) -> Void
typealias SkyFieldFn = @convention(c) (CGEvent, UInt32, Int64) -> Void
@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ wid: UnsafeMutablePointer<CGWindowID>) -> AXError
typealias AXAddRemoteFn = @convention(c) (AXObserver, AXUIElement, CFString, UnsafeMutableRawPointer?) -> AXError

private let skyLib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
private func loadSym<T>(_ name: String, _ t: T.Type) -> T? {
  guard let s = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else { return nil }
  return unsafeBitCast(s, to: t)
}
let skyPost: SkyPostFn? = loadSym("SLEventPostToPid", SkyPostFn.self)
let skyWinLoc: SkyLocFn? = loadSym("CGEventSetWindowLocation", SkyLocFn.self)
let skyField: SkyFieldFn? = loadSym("SLEventSetIntegerValueField", SkyFieldFn.self)
let axAddRemote: AXAddRemoteFn? = loadSym("_AXObserverAddNotificationAndCheckRemote", AXAddRemoteFn.self)

// MARK: - Thread-Safe JSON Output
let outLock = NSLock()
func emit(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
        var str = String(data: data, encoding: .utf8) else { return }
  str.append("\n")
  outLock.lock()
  if let bytes = str.data(using: .utf8) { FileHandle.standardOutput.write(bytes) }
  outLock.unlock()
}

// MARK: - Window Helpers
func cgWindowFrame(_ wid: Int) -> CGRect? {
  guard let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(wid)) as? [[String: Any]])?.first,
        let b = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
  return CGRect(dictionaryRepresentation: b as CFDictionary)
}

func cursorNow() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }
func frontmostPid() -> Int32 {
  var pid: Int32 = 0
  if Thread.isMainThread {
    pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  } else {
    DispatchQueue.main.sync {
      _ = CFRunLoopRunInMode(.defaultMode, 0, false)
      pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    }
  }
  return pid
}

// MARK: - Per-Window Actor (Isolated Queue + Private EventSource + EventNumber)
final class WindowActor {
  let pid: Int32
  let wid: Int
  let queue: DispatchQueue
  let source: CGEventSource?
  var eventSeq: Int64 = 1
  var cachedFrame: CGRect?
  var frameCachedAt: UInt64 = 0

  init(pid: Int32, wid: Int) {
    self.pid = pid
    self.wid = wid
    self.queue = DispatchQueue(label: "river.actor.\(pid).\(wid)", qos: .userInteractive)
    self.source = CGEventSource(stateID: .privateState)
  }

  func frame(refresh: Bool = false) -> CGRect? {
    let now = nowNanos()
    if !refresh, let f = cachedFrame, now &- frameCachedAt < 500_000_000 { return f }
    if let f = cgWindowFrame(wid) {
      cachedFrame = f
      frameCachedAt = now
      return f
    }
    return cachedFrame
  }

  @inline(__always)
  func postPointer(_ type: CGEventType, localX: Double, localY: Double, button: CGMouseButton = .left,
                   clickState: Int64 = 1, pressure: Float = 1.0, eventNum: Int64? = nil, flags: CGEventFlags = [], frame f: CGRect) -> Bool {
    guard let post = skyPost, let loc = skyWinLoc, let field = skyField else { return false }
    let screenPt = CGPoint(x: f.minX + localX, y: f.minY + localY)
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: screenPt, mouseButton: button) else { return false }
    e.location = screenPt
    e.timestamp = CGEventTimestamp(nowNanos())
    if !flags.isEmpty { e.flags = flags }
    e.setIntegerValueField(.mouseEventClickState, value: clickState)
    let evId: Int64
    if let en = eventNum { evId = en } else { eventSeq &+= 1; evId = eventSeq }
    e.setIntegerValueField(.mouseEventNumber, value: evId)
    if pressure >= 0 && pressure <= 1 {
      e.setDoubleValueField(.mouseEventPressure, value: Double(pressure))
    }
    loc(e, CGPoint(x: localX, y: localY))
    for k: UInt32 in [51, 91, 92] { field(e, k, Int64(wid)) }
    field(e, 40, Int64(pid))
    post(pid, e)
    return true
  }

  func postKey(code: CGKeyCode, flags: CGEventFlags = [], keyDown: Bool) -> Bool {
    guard let post = skyPost, let field = skyField,
          let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: keyDown) else { return false }
    e.flags = flags
    e.timestamp = CGEventTimestamp(nowNanos())
    for k: UInt32 in [51, 91, 92] { field(e, k, Int64(wid)) }
    field(e, 40, Int64(pid))
    post(pid, e)
    return true
  }

  func postUnicodeText(_ str: String, paceUs: UInt64 = 0) -> Int {
    guard let post = skyPost, let field = skyField else { return 0 }
    var count = 0
    for ch in str {
      let units = Array(String(ch).utf16)
      guard let d = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
            let u = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { continue }
      d.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      u.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      for k: UInt32 in [51, 91, 92] { field(d, k, Int64(wid)); field(u, k, Int64(wid)) }
      field(d, 40, Int64(pid)); field(u, 40, Int64(pid))
      post(pid, d)
      if paceUs > 0 { machWaitMicros(paceUs) }
      post(pid, u)
      count += 1
    }
    return count
  }

  // Binary stroke_batch protocol:
  // Packed Float32 stream (little-endian):
  //   Stroke record:
  //     opcode (Float32):
  //       1.0 = CLICK (x, y, pressure)            -> 4 floats total
  //       2.0 = STROKE (n_points, [x, y, p] * n)  -> 2 + 3*n floats
  //       3.0 = WAIT_US (us)                      -> 2 floats
  //       4.0 = MOVE (x, y)                       -> 3 floats
  func runBinaryStrokeBatch(data: Data, paceUs: UInt64, strokeGapUs: UInt64, coalesceSafe: Bool = true) -> (strokes: Int, events: Int, elapsedMs: Double) {
    guard let f = frame(refresh: true) else { return (0, 0, 0) }
    let t0 = nowNanos()
    let floatCount = data.count / MemoryLayout<Float32>.size
    var strokes = 0
    var events = 0
    data.withUnsafeBytes { raw in
      let buf = raw.bindMemory(to: Float32.self)
      var idx = 0
      while idx < floatCount {
        let op = Int(buf[idx]); idx += 1
        if op == 1 { // CLICK: x, y, pressure
          guard idx + 2 < floatCount else { break }
          let x = Double(buf[idx]), y = Double(buf[idx + 1]), p = buf[idx + 2]; idx += 3
          eventSeq &+= 1; let evId = eventSeq
          _ = postPointer(.leftMouseDown, localX: x, localY: y, pressure: p, eventNum: evId, frame: f)
          if paceUs > 0 { machWaitMicros(paceUs) }
          _ = postPointer(.leftMouseUp, localX: x, localY: y, pressure: 0, eventNum: evId, frame: f)
          events += 2; strokes += 1
          if strokeGapUs > 0 { machWaitMicros(strokeGapUs) }
        } else if op == 2 { // STROKE: n, [x, y, p]*n
          guard idx < floatCount else { break }
          let n = Int(buf[idx]); idx += 1
          guard n >= 1, idx + n * 3 <= floatCount else { break }
          let x0 = Double(buf[idx]), y0 = Double(buf[idx + 1]), p0 = buf[idx + 2]
          eventSeq &+= 1; let evId = eventSeq
          if !coalesceSafe {
            // Prime cursor location before mouseDown so Qt/Electron/AppKit apps never draw a bridge from previous stroke!
            _ = postPointer(.mouseMoved, localX: x0, localY: y0, pressure: 0, eventNum: evId, frame: f)
            events += 1
          }
          _ = postPointer(.leftMouseDown, localX: x0, localY: y0, pressure: p0, eventNum: evId, frame: f)
          events += 1
          if n == 1 {
            if paceUs > 0 { machWaitMicros(paceUs) }
            _ = postPointer(.leftMouseUp, localX: x0, localY: y0, pressure: 0, eventNum: evId, frame: f)
            events += 1
          } else if n == 2 && coalesceSafe {
            // SkyLight coalescing-safe 2-point brushstroke: leftMouseDown(p0) -> leftMouseUp(p1)
            // macOS WindowServer NEVER coalesces mouseDown/mouseUp across strokes (0% cross-stroke streaks!)
            let x1 = Double(buf[idx + 3]), y1 = Double(buf[idx + 4]), p1 = buf[idx + 5]
            if paceUs > 0 { machWaitMicros(paceUs) }
            _ = postPointer(.leftMouseUp, localX: x1, localY: y1, pressure: p1, eventNum: evId, frame: f)
            events += 1
          } else if n > 2 && coalesceSafe && paceUs < 1500 {
            // High-speed coalescing-safe curved polyline: decompose into connected (mouseDown -> mouseUp) chord segments!
            // Eliminates macOS WindowServer leftMouseDragged FIFO coalescing across rapid brushstrokes (0% stray streaks!).
            let x1 = Double(buf[idx + 3]), y1 = Double(buf[idx + 4]), p1 = buf[idx + 5]
            if paceUs > 0 { machWaitMicros(paceUs) }
            _ = postPointer(.leftMouseUp, localX: x1, localY: y1, pressure: p1, eventNum: evId, frame: f)
            events += 1
            for k in 2..<n {
              let prevBase = idx + (k - 1) * 3
              let base = idx + k * 3
              let px = Double(buf[prevBase]), py = Double(buf[prevBase + 1]), pp = buf[prevBase + 2]
              let xk = Double(buf[base]), yk = Double(buf[base + 1]), pk = buf[base + 2]
              eventSeq &+= 1; let segId = eventSeq
              _ = postPointer(.leftMouseDown, localX: px, localY: py, pressure: pp, eventNum: segId, frame: f)
              if paceUs > 0 { machWaitMicros(paceUs) }
              _ = postPointer(.leftMouseUp, localX: xk, localY: yk, pressure: pk, eventNum: segId, frame: f)
              events += 2
            }
          } else {
            for k in 1..<n {
              let base = idx + k * 3
              let xk = Double(buf[base]), yk = Double(buf[base + 1]), pk = buf[base + 2]
              if paceUs > 0 { machWaitMicros(paceUs) }
              if k == n - 1 {
                if !coalesceSafe {
                  _ = postPointer(.leftMouseDragged, localX: xk, localY: yk, pressure: pk, eventNum: evId, frame: f)
                  events += 1
                }
                _ = postPointer(.leftMouseUp, localX: xk, localY: yk, pressure: pk, eventNum: evId, frame: f)
                events += 1
              } else {
                _ = postPointer(.leftMouseDragged, localX: xk, localY: yk, pressure: pk, eventNum: evId, frame: f)
                events += 1
              }
            }
          }
          idx += n * 3
          strokes += 1
          if strokeGapUs > 0 { machWaitMicros(strokeGapUs) }
        } else if op == 3 { // WAIT_US
          guard idx < floatCount else { break }
          let us = UInt64(max(0, buf[idx])); idx += 1
          machWaitMicros(us)
        } else if op == 4 { // MOVE
          guard idx + 1 < floatCount else { break }
          let x = Double(buf[idx]), y = Double(buf[idx + 1]); idx += 2
          _ = postPointer(.mouseMoved, localX: x, localY: y, pressure: 0, frame: f)
          events += 1
          if paceUs > 0 { machWaitMicros(paceUs) }
        } else {
          break
        }
      }
    }
    let ms = Double(nowNanos() &- t0) / 1e6
    return (strokes, events, ms)
  }
}

final class ActorPool {
  private let lock = NSLock()
  private var map: [String: WindowActor] = [:]
  func actor(pid: Int32, wid: Int) -> WindowActor {
    let key = "\(pid):\(wid)"
    lock.lock(); defer { lock.unlock() }
    if let a = map[key] { return a }
    let a = WindowActor(pid: pid, wid: wid)
    map[key] = a
    return a
  }
  func count() -> Int { lock.lock(); defer { lock.unlock() }; return map.count }
}

let actorPool = ActorPool()

// MARK: - Metal Vision & Compute Engine (Apple Silicon Zero-Copy)
struct TargetDetectUniforms {
  var width: UInt32
  var height: UInt32
  var roiX: UInt32
  var roiY: UInt32
  var roiW: UInt32
  var roiH: UInt32
  var targetMinR: Float
  var targetMaxR: Float
  var targetMinG: Float
  var targetMaxG: Float
  var targetMinB: Float
  var targetMaxB: Float
  var hazardMinR: Float
  var hazardMaxR: Float
  var hazardMinG: Float
  var hazardMaxG: Float
  var hazardMinB: Float
  var hazardMaxB: Float
  var playerMinR: Float
  var playerMaxR: Float
  var playerMinG: Float
  var playerMaxG: Float
  var playerMinB: Float
  var playerMaxB: Float
}

// Grid accumulator: 16x12 coarse spatial cells for multi-target/multi-hazard separation on GPU!
let GRID_COLS = 16
let GRID_ROWS = 12
let GRID_CELLS = GRID_COLS * GRID_ROWS

struct GridCellAtomic {
  var count: UInt32
  var sumX: UInt32
  var sumY: UInt32
  var pad: UInt32
}

struct TileDiffOut {
  var sumDiffSq: Float
  var sumRef: Float
  var sumCur: Float
  var sumRefSq: Float
  var sumCurSq: Float
  var sumRefCur: Float
  var count: UInt32
  var pad: UInt32
}

let METAL_SHADER_SOURCE = """
#include <metal_stdlib>
using namespace metal;

struct TargetDetectUniforms {
  uint width;
  uint height;
  uint roiX;
  uint roiY;
  uint roiW;
  uint roiH;
  float targetMinR, targetMaxR, targetMinG, targetMaxG, targetMinB, targetMaxB;
  float hazardMinR, hazardMaxR, hazardMinG, hazardMaxG, hazardMinB, hazardMaxB;
  float playerMinR, playerMaxR, playerMinG, playerMaxG, playerMinB, playerMaxB;
};

struct GridCell {
  atomic_uint count;
  atomic_uint sumX;
  atomic_uint sumY;
  atomic_uint pad;
};

// Detects targets (channel 0), hazards (channel 1), and player avatar (channel 2)
// into 16x12 spatial grid cells directly from zero-copy SCStream BGRA MTLTexture!
kernel void detect_entities(
  texture2d<float, access::read> frameTex [[texture(0)]],
  constant TargetDetectUniforms& u [[buffer(0)]],
  device GridCell* targetCells [[buffer(1)]],
  device GridCell* hazardCells [[buffer(2)]],
  device GridCell* playerCell [[buffer(3)]],
  uint2 gid [[thread_position_in_grid]]
) {
  if (gid.x >= u.roiW || gid.y >= u.roiH) return;
  uint px = u.roiX + gid.x;
  uint py = u.roiY + gid.y;
  if (px >= u.width || py >= u.height) return;

  float4 c = frameTex.read(uint2(px, py)); // BGRA8Unorm reads as (r, g, b, a) in Metal!
  float r = c.r, g = c.g, b = c.b;

  uint gx = min(15u, (gid.x * 16u) / max(1u, u.roiW));
  uint gy = min(11u, (gid.y * 12u) / max(1u, u.roiH));
  uint idx = gy * 16u + gx;

  if (r >= u.targetMinR && r <= u.targetMaxR &&
      g >= u.targetMinG && g <= u.targetMaxG &&
      b >= u.targetMinB && b <= u.targetMaxB) {
    atomic_fetch_add_explicit(&targetCells[idx].count, 1u, memory_order_relaxed);
    atomic_fetch_add_explicit(&targetCells[idx].sumX, gid.x, memory_order_relaxed);
    atomic_fetch_add_explicit(&targetCells[idx].sumY, gid.y, memory_order_relaxed);
  }
  if (r >= u.hazardMinR && r <= u.hazardMaxR &&
      g >= u.hazardMinG && g <= u.hazardMaxG &&
      b >= u.hazardMinB && b <= u.hazardMaxB) {
    atomic_fetch_add_explicit(&hazardCells[idx].count, 1u, memory_order_relaxed);
    atomic_fetch_add_explicit(&hazardCells[idx].sumX, gid.x, memory_order_relaxed);
    atomic_fetch_add_explicit(&hazardCells[idx].sumY, gid.y, memory_order_relaxed);
  }
  if (r >= u.playerMinR && r <= u.playerMaxR &&
      g >= u.playerMinG && g <= u.playerMaxG &&
      b >= u.playerMinB && b <= u.playerMaxB) {
    atomic_fetch_add_explicit(&playerCell[0].count, 1u, memory_order_relaxed);
    atomic_fetch_add_explicit(&playerCell[0].sumX, gid.x, memory_order_relaxed);
    atomic_fetch_add_explicit(&playerCell[0].sumY, gid.y, memory_order_relaxed);
  }
}

struct TileDiffUniforms {
  uint width;
  uint height;
  uint tileSize;
  uint tilesX;
  uint tilesY;
  uint offX;
  uint offY;
};

struct TileStats {
  float sumDiffSq;
  float sumRef;
  float sumCur;
  float sumRefSq;
  float sumCurSq;
  float sumRefCur;
  uint count;
  uint pad;
};

// One thread per tile computes exact luma SSIM components + RGB MSE directly on GPU!
kernel void canvas_tile_diff(
  texture2d<float, access::read> curTex [[texture(0)]],
  texture2d<float, access::read> refTex [[texture(1)]],
  constant TileDiffUniforms& u [[buffer(0)]],
  device TileStats* outStats [[buffer(1)]],
  uint2 tid [[thread_position_in_grid]]
) {
  if (tid.x >= u.tilesX || tid.y >= u.tilesY) return;
  uint x0 = tid.x * u.tileSize;
  uint y0 = tid.y * u.tileSize;
  uint x1 = min(u.width, x0 + u.tileSize);
  uint y1 = min(u.height, y0 + u.tileSize);

  float sDiffSq = 0, sRef = 0, sCur = 0, sRefSq = 0, sCurSq = 0, sRefCur = 0;
  uint cnt = 0;
  uint curW = curTex.get_width();
  uint curH = curTex.get_height();

  for (uint y = y0; y < y1; y++) {
    for (uint x = x0; x < x1; x++) {
      uint cx = min(curW - 1, u.offX + x);
      uint cy = min(curH - 1, u.offY + y);
      float3 cur = curTex.read(uint2(cx, cy)).rgb;
      float3 ref = refTex.read(uint2(x, y)).rgb;
      float3 d = cur - ref;
      sDiffSq += dot(d, d) / 3.0f;
      float lCur = 0.299f * cur.r + 0.587f * cur.g + 0.114f * cur.b;
      float lRef = 0.299f * ref.r + 0.587f * ref.g + 0.114f * ref.b;
      sRef += lRef; sCur += lCur;
      sRefSq += lRef * lRef; sCurSq += lCur * lCur;
      sRefCur += lRef * lCur;
      cnt++;
    }
  }
  uint idx = tid.y * u.tilesX + tid.x;
  outStats[idx] = { sDiffSq, sRef, sCur, sRefSq, sCurSq, sRefCur, cnt, 0u };
}
"""

final class MetalVisionEngine {
  let device: MTLDevice
  let queue: MTLCommandQueue
  var texCache: CVMetalTextureCache?
  let detectPSO: MTLComputePipelineState
  let diffPSO: MTLComputePipelineState

  let targetBuf: MTLBuffer
  let hazardBuf: MTLBuffer
  let playerBuf: MTLBuffer

  init?() {
    guard let dev = MTLCreateSystemDefaultDevice(),
          let q = dev.makeCommandQueue() else { return nil }
    self.device = dev
    self.queue = q
    CVMetalTextureCacheCreate(nil, nil, dev, nil, &texCache)
    guard let lib = try? dev.makeLibrary(source: METAL_SHADER_SOURCE, options: nil),
          let fDetect = lib.makeFunction(name: "detect_entities"),
          let fDiff = lib.makeFunction(name: "canvas_tile_diff"),
          let pDetect = try? dev.makeComputePipelineState(function: fDetect),
          let pDiff = try? dev.makeComputePipelineState(function: fDiff) else { return nil }
    self.detectPSO = pDetect
    self.diffPSO = pDiff
    let cellBytes = MemoryLayout<GridCellAtomic>.stride
    self.targetBuf = dev.makeBuffer(length: GRID_CELLS * cellBytes, options: .storageModeShared)!
    self.hazardBuf = dev.makeBuffer(length: GRID_CELLS * cellBytes, options: .storageModeShared)!
    self.playerBuf = dev.makeBuffer(length: cellBytes, options: .storageModeShared)!
  }

  func zeroCopyTexture(from pb: CVPixelBuffer) -> MTLTexture? {
    guard let cache = texCache else { return nil }
    let w = CVPixelBufferGetWidth(pb)
    let h = CVPixelBufferGetHeight(pb)
    var cvTex: CVMetalTexture?
    let st = CVMetalTextureCacheCreateTextureFromImage(
      nil, cache, pb, nil, .bgra8Unorm, w, h, 0, &cvTex
    )
    guard st == kCVReturnSuccess, let t = cvTex else { return nil }
    return CVMetalTextureGetTexture(t)
  }

  func loadPNGorJPGTexture(path: String) -> MTLTexture? {
    guard let img = NSImage(contentsOfFile: path),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
    let w = cg.width, h = cg.height
    var rgba = [UInt8](repeating: 0, count: w * h * 4)
    let ok: Bool = rgba.withUnsafeMutableBytes { buf in
      guard let ctx = CGContext(
        data: buf.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
      ) else { return false }
      ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
      return true
    }
    guard ok else { return nil }
    let desc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba8Unorm, width: w, height: h, mipmapped: false)
    desc.usage = [.shaderRead]
    guard let tex = device.makeTexture(descriptor: desc) else { return nil }
    tex.replace(region: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0, withBytes: rgba, bytesPerRow: w * 4)
    return tex
  }

  struct DetectedBlob {
    var x: Double
    var y: Double
    var pixels: Int
  }

  func detectEntities(in tex: MTLTexture, uniforms uIn: TargetDetectUniforms) -> (targets: [DetectedBlob], hazards: [DetectedBlob], player: DetectedBlob?, gpuMs: Double) {
    let t0 = nowNanos()
    memset(targetBuf.contents(), 0, targetBuf.length)
    memset(hazardBuf.contents(), 0, hazardBuf.length)
    memset(playerBuf.contents(), 0, playerBuf.length)
    var u = uIn
    guard let cb = queue.makeCommandBuffer(), let enc = cb.makeComputeCommandEncoder() else {
      return ([], [], nil, 0)
    }
    enc.setComputePipelineState(detectPSO)
    enc.setTexture(tex, index: 0)
    enc.setBytes(&u, length: MemoryLayout<TargetDetectUniforms>.stride, index: 0)
    enc.setBuffer(targetBuf, offset: 0, index: 1)
    enc.setBuffer(hazardBuf, offset: 0, index: 2)
    enc.setBuffer(playerBuf, offset: 0, index: 3)
    let tg = MTLSize(width: 16, height: 16, depth: 1)
    let grid = MTLSize(width: Int(u.roiW), height: Int(u.roiH), depth: 1)
    enc.dispatchThreads(grid, threadsPerThreadgroup: tg)
    enc.endEncoding()
    cb.commit()
    cb.waitUntilCompleted()
    let gpuMs = Double(nowNanos() &- t0) / 1e6

    func clusterCells(_ ptr: UnsafePointer<GridCellAtomic>, minPx: Int) -> [DetectedBlob] {
      // Merge 8-connected non-empty cells into distinct entity blobs
      var visited = [Bool](repeating: false, count: GRID_CELLS)
      var blobs: [DetectedBlob] = []
      for i in 0..<GRID_CELLS {
        if visited[i] || ptr[i].count < 3 { continue }
        var stack = [i]; visited[i] = true
        var totC: UInt64 = 0, totX: UInt64 = 0, totY: UInt64 = 0
        while let cur = stack.popLast() {
          let cell = ptr[cur]
          totC += UInt64(cell.count); totX += UInt64(cell.sumX); totY += UInt64(cell.sumY)
          let cx = cur % GRID_COLS, cy = cur / GRID_COLS
          for dy in -1...1 {
            for dx in -1...1 {
              let nx = cx + dx, ny = cy + dy
              if nx >= 0 && nx < GRID_COLS && ny >= 0 && ny < GRID_ROWS {
                let ni = ny * GRID_COLS + nx
                if !visited[ni] && ptr[ni].count >= 3 { visited[ni] = true; stack.append(ni) }
              }
            }
          }
        }
        if Int(totC) >= minPx {
          blobs.append(DetectedBlob(x: Double(totX) / Double(totC), y: Double(totY) / Double(totC), pixels: Int(totC)))
        }
      }
      return blobs
    }

    let tPtr = targetBuf.contents().bindMemory(to: GridCellAtomic.self, capacity: GRID_CELLS)
    let hPtr = hazardBuf.contents().bindMemory(to: GridCellAtomic.self, capacity: GRID_CELLS)
    let pPtr = playerBuf.contents().bindMemory(to: GridCellAtomic.self, capacity: 1)
    let targets = clusterCells(tPtr, minPx: 12)
    let hazards = clusterCells(hPtr, minPx: 10)
    var player: DetectedBlob? = nil
    if pPtr[0].count >= 12 {
      player = DetectedBlob(x: Double(pPtr[0].sumX) / Double(pPtr[0].count), y: Double(pPtr[0].sumY) / Double(pPtr[0].count), pixels: Int(pPtr[0].count))
    }
    return (targets, hazards, player, gpuMs)
  }

  func computeResidualSSIM(curTex: MTLTexture, refTex: MTLTexture, offX: Int = 0, offY: Int = 0, tileSize: Int = 16) -> [String: Any] {
    let t0 = nowNanos()
    let w = refTex.width, h = refTex.height
    let tilesX = (w + tileSize - 1) / tileSize
    let tilesY = (h + tileSize - 1) / tileSize
    let totalTiles = tilesX * tilesY
    guard let outBuf = device.makeBuffer(length: totalTiles * MemoryLayout<TileDiffOut>.stride, options: .storageModeShared),
          let cb = queue.makeCommandBuffer(), let enc = cb.makeComputeCommandEncoder() else {
      return ["ok": false, "error": "metal buffer failed"]
    }
    struct TileDiffU { var width, height, tileSize, tilesX, tilesY, offX, offY: UInt32 }
    var u = TileDiffU(width: UInt32(w), height: UInt32(h), tileSize: UInt32(tileSize),
                      tilesX: UInt32(tilesX), tilesY: UInt32(tilesY), offX: UInt32(max(0, offX)), offY: UInt32(max(0, offY)))
    enc.setComputePipelineState(diffPSO)
    enc.setTexture(curTex, index: 0)
    enc.setTexture(refTex, index: 1)
    enc.setBytes(&u, length: MemoryLayout<TileDiffU>.stride, index: 0)
    enc.setBuffer(outBuf, offset: 0, index: 1)
    enc.dispatchThreads(MTLSize(width: tilesX, height: tilesY, depth: 1),
                        threadsPerThreadgroup: MTLSize(width: min(8, tilesX), height: min(8, tilesY), depth: 1))
    enc.endEncoding()
    cb.commit()
    cb.waitUntilCompleted()
    let gpuMs = Double(nowNanos() &- t0) / 1e6

    let ptr = outBuf.contents().bindMemory(to: TileDiffOut.self, capacity: totalTiles)
    var ssimSum = 0.0, mseSum = 0.0
    var totPx: UInt64 = 0
    var hotTiles: [[String: Any]] = []
    let c1 = 0.01 * 0.01, c2 = 0.03 * 0.03
    for i in 0..<totalTiles {
      let s = ptr[i]
      guard s.count > 0 else { continue }
      let n = Double(s.count)
      let muR = Double(s.sumRef) / n, muC = Double(s.sumCur) / n
      let varR = max(0.0, Double(s.sumRefSq) / n - muR * muR)
      let varC = max(0.0, Double(s.sumCurSq) / n - muC * muC)
      let cov = Double(s.sumRefCur) / n - muR * muC
      let ssim = ((2 * muR * muC + c1) * (2 * cov + c2)) / ((muR * muR + muC * muC + c1) * (varR + varC + c2))
      ssimSum += ssim
      mseSum += Double(s.sumDiffSq)
      totPx += UInt64(s.count)
      let tileMse = Double(s.sumDiffSq) / n
      hotTiles.append(["tx": i % tilesX, "ty": i / tilesX, "mse": tileMse, "ssim": ssim])
    }
    let meanSSIM = ssimSum / Double(max(1, totalTiles))
    let meanMSE = mseSum / Double(max(1, Int(totPx)))
    let psnr = meanMSE > 1e-10 ? 10.0 * log10(1.0 / meanMSE) : 99.0
    hotTiles.sort { ($0["mse"] as! Double) > ($1["mse"] as! Double) }
    return [
      "ok": true, "ssim": meanSSIM, "mse": meanMSE, "psnr": psnr, "gpu_ms": gpuMs,
      "tiles_x": tilesX, "tiles_y": tilesY, "tile_size": tileSize,
      "top_hot_tiles": Array(hotTiles.prefix(32))
    ]
  }
}

let metalEngine = MetalVisionEngine()

// MARK: - Zero-Copy Persistent SCStream Capture per Window
final class WindowStreamHub: NSObject, SCStreamOutput, SCStreamDelegate {
  let wid: CGWindowID
  let queue: DispatchQueue
  var stream: SCStream?
  let lock = NSLock()
  var latestBuffer: CVPixelBuffer?
  var latestTimestampNs: UInt64 = 0
  var frameCount: Int = 0
  var frameCallback: ((CVPixelBuffer, UInt64) -> Void)?

  init(wid: CGWindowID) {
    self.wid = wid
    self.queue = DispatchQueue(label: "river.scstream.\(wid)", qos: .userInteractive)
    super.init()
  }

  func start(fps: Int = 120, scale: Double = 1.0) async -> [String: Any] {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
      guard let w = content.windows.first(where: { $0.windowID == wid }) else {
        return ["ok": false, "error": "window \(wid) not found in SCShareableContent"]
      }
      let cfg = SCStreamConfiguration()
      cfg.width = max(16, Int(w.frame.width * scale))
      cfg.height = max(16, Int(w.frame.height * scale))
      cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, min(240, fps))))
      cfg.pixelFormat = kCVPixelFormatType_32BGRA
      cfg.queueDepth = 3
      cfg.showsCursor = false
      cfg.capturesAudio = false
      let filter = SCContentFilter(desktopIndependentWindow: w)
      let s = SCStream(filter: filter, configuration: cfg, delegate: self)
      try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
      try await s.startCapture()
      self.stream = s
      return ["ok": true, "wid": Int(wid), "w": cfg.width, "h": cfg.height, "fps": fps]
    } catch {
      return ["ok": false, "error": "stream start failed: \(error.localizedDescription)"]
    }
  }

  private func clearState() {
    lock.lock(); latestBuffer = nil; frameCallback = nil; lock.unlock()
  }

  func stop() async {
    if let s = stream { try? await s.stopCapture(); stream = nil }
    clearState()
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sb.isValid else { return }
    if let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
       let raw = arr.first?[.status] as? Int, let st = SCFrameStatus(rawValue: raw), st != .complete { return }
    guard let pb = CMSampleBufferGetImageBuffer(sb) else { return }
    let ts = nowNanos()
    lock.lock()
    latestBuffer = pb
    latestTimestampNs = ts
    frameCount += 1
    let cb = frameCallback
    lock.unlock()
    cb?(pb, ts)
  }

  func snapshotBuffer() -> (CVPixelBuffer?, UInt64, Int) {
    lock.lock(); defer { lock.unlock() }
    return (latestBuffer, latestTimestampNs, frameCount)
  }
}

final class StreamRegistry {
  private let lock = NSLock()
  private var hubs: [CGWindowID: WindowStreamHub] = [:]
  private var roiBaselines: [CGWindowID: (x: Int, y: Int, w: Int, h: Int, rgb: [UInt8])] = [:]
  func get(_ wid: CGWindowID) -> WindowStreamHub? { lock.lock(); defer { lock.unlock() }; return hubs[wid] }
  func set(_ wid: CGWindowID, _ h: WindowStreamHub) { lock.lock(); defer { lock.unlock() }; hubs[wid] = h }
  func count() -> Int { lock.lock(); defer { lock.unlock() }; return hubs.count }
  func remove(_ wid: CGWindowID) -> WindowStreamHub? {
    lock.lock(); defer { lock.unlock() }
    roiBaselines.removeValue(forKey: wid)
    return hubs.removeValue(forKey: wid)
  }
  func removeAll() -> [WindowStreamHub] {
    lock.lock(); defer { lock.unlock() }
    let all = Array(hubs.values)
    hubs.removeAll()
    roiBaselines.removeAll()
    return all
  }
  func setBaseline(_ wid: CGWindowID, x: Int, y: Int, w: Int, h: Int, rgb: [UInt8]) {
    lock.lock(); defer { lock.unlock() }; roiBaselines[wid] = (x, y, w, h, rgb)
  }
  func getBaseline(_ wid: CGWindowID) -> (x: Int, y: Int, w: Int, h: Int, rgb: [UInt8])? {
    lock.lock(); defer { lock.unlock() }; return roiBaselines[wid]
  }
}
let streamReg = StreamRegistry()

// Fast Zero-Copy CPU read of a small ROI directly from an active SCStream CVPixelBuffer (< 0.4ms)
func samplePixelBufferROI(_ pb: CVPixelBuffer, x: Int, y: Int, w: Int, h: Int) -> (w: Int, h: Int, rgb: [UInt8])? {
  CVPixelBufferLockBaseAddress(pb, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
  guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
  let pw = CVPixelBufferGetWidth(pb)
  let ph = CVPixelBufferGetHeight(pb)
  let bpr = CVPixelBufferGetBytesPerRow(pb)
  let rx0 = max(0, min(pw - 1, x))
  let ry0 = max(0, min(ph - 1, y))
  let rw = max(1, min(w, pw - rx0))
  let rh = max(1, min(h, ph - ry0))
  var out = [UInt8](repeating: 0, count: rw * rh * 3)
  let ptr = base.assumingMemoryBound(to: UInt8.self)
  var oi = 0
  for row in 0..<rh {
    let rowPtr = ptr + (ry0 + row) * bpr + rx0 * 4
    for col in 0..<rw {
      // BGRA -> RGB
      out[oi]     = rowPtr[col * 4 + 2]
      out[oi + 1] = rowPtr[col * 4 + 1]
      out[oi + 2] = rowPtr[col * 4]
      oi += 3
    }
  }
  return (rw, rh, out)
}

func diffROIRGB(_ a: [UInt8], _ b: [UInt8], thresh: Int = 18) -> (changed: Int, total: Int, meanDelta: Double) {
  let n = min(a.count, b.count) / 3
  guard n > 0 else { return (0, 0, 0) }
  var changed = 0
  var sumDelta = 0
  for i in 0..<n {
    let idx = i * 3
    let d = abs(Int(a[idx]) - Int(b[idx])) + abs(Int(a[idx + 1]) - Int(b[idx + 1])) + abs(Int(a[idx + 2]) - Int(b[idx + 2]))
    sumDelta += d
    if d >= thresh * 3 { changed += 1 }
  }
  return (changed, n, Double(sumDelta) / Double(n * 3))
}

// MARK: - One-Shot Background Window Capture + Local Apple Silicon Vision OCR
private let sharedCIContext = CIContext(options: [.useSoftwareRenderer: false])

private let scKitLock = NSLock()
private var scKitTimedOutAt: UInt64 = 0

func captureWindowViaScreencaptureCLI(wid: CGWindowID, frame: CGRect) -> (image: CGImage, frame: CGRect)? {
  let tmp = "/tmp/river-v2-cap-\(getpid())-\(wid)-\(nowNanos()).png"
  defer { try? FileManager.default.removeItem(atPath: tmp) }
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  proc.arguments = ["-l", "\(wid)", "-x", "-o", tmp]
  proc.standardOutput = FileHandle.nullDevice
  proc.standardError = FileHandle.nullDevice
  do {
    try proc.run()
    proc.waitUntilExit()
  } catch { return nil }
  guard proc.terminationStatus == 0,
        let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: tmp) as CFURL, nil),
        let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
  return (cg, frame)
}

func captureWindowViaSCKitBounded(wid: CGWindowID, scale: Double, timeoutSec: Double = 0.9) -> (image: CGImage, frame: CGRect)? {
  let now = nowNanos()
  scKitLock.lock()
  // Cooldown 30s after a ScreenCaptureKit timeout instead of permanently disabling SCKit forever
  let skip = scKitTimedOutAt > 0 && (now &- scKitTimedOutAt) < 30_000_000_000
  scKitLock.unlock()
  if skip { return nil }

  let sem = DispatchSemaphore(value: 0)
  let boxLock = NSLock()
  var result: (image: CGImage, frame: CGRect)? = nil
  var finished = false

  SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, _ in
    guard let w = content?.windows.first(where: { $0.windowID == wid }) else {
      boxLock.lock(); let shouldSig = !finished; finished = true; boxLock.unlock()
      if shouldSig { sem.signal() }
      return
    }
    let cfg = SCStreamConfiguration()
    cfg.width = max(16, Int((w.frame.width * scale).rounded()))
    cfg.height = max(16, Int((w.frame.height * scale).rounded()))
    cfg.showsCursor = false
    cfg.capturesAudio = false
    cfg.scalesToFit = true
    let filter = SCContentFilter(desktopIndependentWindow: w)
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { cg, _ in
      boxLock.lock()
      let shouldSig = !finished
      if shouldSig {
        if let cg { result = (cg, w.frame) }
        finished = true
      }
      boxLock.unlock()
      if shouldSig { sem.signal() }
    }
  }

  let waitRes = sem.wait(timeout: .now() + timeoutSec)
  if waitRes == .timedOut {
    boxLock.lock(); finished = true; boxLock.unlock()
    scKitLock.lock(); scKitTimedOutAt = nowNanos(); scKitLock.unlock()
    return nil
  }
  return result
}

func captureWindowCGImage(wid: CGWindowID, scale: Double = 2.0) -> (image: CGImage, frame: CGRect)? {
  // 1. Fast zero-copy path if an active SCStream already holds a live CVPixelBuffer for this window
  if let hub = streamReg.get(wid), let f = cgWindowFrame(Int(wid)) {
    let (pb, _, _) = hub.snapshotBuffer()
    if let buf = pb {
      let ci = CIImage(cvPixelBuffer: buf)
      if let cg = sharedCIContext.createCGImage(ci, from: ci.extent) {
        return (cg, f)
      }
    }
  }
  // 2. Bounded ScreenCaptureKit one-shot capture (~15-35ms inside authorized daemon TCC context, 0 focus steal!)
  if let scSnap = captureWindowViaSCKitBounded(wid: wid, scale: scale, timeoutSec: 0.9) {
    return scSnap
  }
  // 3. Universal background fallback via Apple-signed /usr/sbin/screencapture -l <wid> -x -o (~110ms, works even without SCK TCC)
  guard let f = cgWindowFrame(Int(wid)) else { return nil }
  return captureWindowViaScreencaptureCLI(wid: wid, frame: f)
}

func scaleCGImageIfNeeded(_ img: CGImage, maxDim: Int) -> CGImage {
  guard maxDim > 0 else { return img }
  let w = img.width, h = img.height
  let longest = max(w, h)
  guard longest > maxDim else { return img }
  let ratio = Double(maxDim) / Double(longest)
  let nw = max(1, Int((Double(w) * ratio).rounded()))
  let nh = max(1, Int((Double(h) * ratio).rounded()))
  guard let cs = img.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
        let ctx = CGContext(data: nil, width: nw, height: nh, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
    return img
  }
  ctx.interpolationQuality = .high
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: nw, height: nh))
  return ctx.makeImage() ?? img
}

func writeCGImage(_ img: CGImage, toPath path: String, quality: Double = 0.72) -> Bool {
  let lower = path.lowercased()
  let isJpg = lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg")
  let uti: CFString = (isJpg ? "public.jpeg" : "public.png") as CFString
  let url = URL(fileURLWithPath: path)
  try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
  guard let dest = CGImageDestinationCreateWithURL(url as CFURL, uti, 1, nil) else { return false }
  let props: CFDictionary? = isJpg ? ([kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary) : nil
  CGImageDestinationAddImage(dest, img, props)
  return CGImageDestinationFinalize(dest)
}

private var cachedSupportedOcrLangs: [String]? = nil
private let ocrLangLock = NSLock()

func resolveOcrLanguages(_ requested: [String], req: VNRecognizeTextRequest) -> [String] {
  ocrLangLock.lock()
  var supported = cachedSupportedOcrLangs
  ocrLangLock.unlock()
  if supported == nil {
    supported = (try? req.supportedRecognitionLanguages()) ?? ["en-US"]
    ocrLangLock.lock(); cachedSupportedOcrLangs = supported; ocrLangLock.unlock()
  }
  let sup = supported ?? ["en-US"]
  let supSet = Set(sup)
  var out: [String] = []
  for raw in (requested.isEmpty ? ["vi-VN", "en-US"] : requested) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    let low = trimmed.lowercased()
    var mapped: String? = nil
    if supSet.contains(trimmed) {
      mapped = trimmed
    } else if low == "vi" || low == "vi-vn" || low == "vi-vt" {
      mapped = sup.first(where: { $0.lowercased().hasPrefix("vi") })
    } else {
      let prefix = String(low.prefix(2))
      mapped = sup.first(where: { $0.lowercased().hasPrefix(prefix) })
    }
    if let m = mapped, !out.contains(m) { out.append(m) }
  }
  if out.isEmpty { out = [sup.first ?? "en-US"] }
  return out
}

private let visionQueue = DispatchQueue(label: "river.vision.ocr", qos: .userInitiated)

func prewarmVisionOCR() {
  visionQueue.async {
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(data: nil, width: 64, height: 32, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
          let img = ctx.makeImage() else { return }
    let req = VNRecognizeTextRequest()
    if #available(macOS 13.0, *) { req.revision = VNRecognizeTextRequestRevision3 }
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = true
    req.automaticallyDetectsLanguage = false
    req.recognitionLanguages = resolveOcrLanguages(["vi-VN", "en-US"], req: req)
    try? VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
  }
}

func parseNormalizedRoi(_ raw: Any?) -> CGRect? {
  guard let arr = raw as? [NSNumber], arr.count == 4 else { return nil }
  let rx = max(0.0, min(0.99, arr[0].doubleValue))
  let ry = max(0.0, min(0.99, arr[1].doubleValue))
  let rw = max(0.01, min(1.0 - rx, arr[2].doubleValue))
  let rh = max(0.01, min(1.0 - ry, arr[3].doubleValue))
  return CGRect(x: rx, y: ry, width: rw, height: rh)
}

func cropAndBoostForOcr(_ cgImage: CGImage, roi: CGRect?, accurate: Bool) -> (image: CGImage, appliedRoi: CGRect) {
  let appliedRoi = roi ?? CGRect(x: 0, y: 0, width: 1, height: 1)
  var img = cgImage
  if let r = roi {
    let w = Double(cgImage.width), h = Double(cgImage.height)
    let pxRect = CGRect(
      x: (r.minX * w).rounded(.down),
      y: (r.minY * h).rounded(.down),
      width: max(8.0, (r.width * w).rounded(.up)),
      height: max(8.0, (r.height * h).rounded(.up))
    ).intersection(CGRect(x: 0, y: 0, width: w, height: h))
    if !pxRect.isNull && pxRect.width >= 8 && pxRect.height >= 8, let cropped = cgImage.cropping(to: pxRect) {
      img = cropped
    }
  }
  // Empirical Vietnamese/diacritic accuracy boost: narrow/portrait crops (< 1150px wide) lose small tone marks
  // at 1x/2x scale; upscaling cleanly to ~1400px wide costs only ~9ms on Apple Silicon while raising diacritic fidelity!
  if accurate && img.width > 120 && img.width < 1150 {
    let targetW = min(1440.0, Double(img.width) * 2.0)
    let mult = min(2.0, min(targetW / Double(img.width), 2400.0 / Double(max(1, img.height))))
    if mult >= 1.25 {
      let nw = max(16, Int((Double(img.width) * mult).rounded()))
      let nh = max(16, Int((Double(img.height) * mult).rounded()))
      if let cs = img.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
         let ctx = CGContext(data: nil, width: nw, height: nh, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) {
        ctx.interpolationQuality = .high
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: nw, height: nh))
        if let upscaled = ctx.makeImage() { img = upscaled }
      }
    }
  }
  return (img, appliedRoi)
}

func groupOcrBlocks(_ items: [[String: Any]], winFrame: CGRect) -> [[String: Any]] {
  struct LineBox {
    let text: String
    let conf: Double
    let x: Double
    let y: Double
    let w: Double
    let h: Double
  }
  var lines: [LineBox] = []
  for it in items {
    guard let txt = it["text"] as? String, !txt.isEmpty,
          let lf = it["local_frame"] as? [String: Int],
          let x = lf["x"], let y = lf["y"], let w = lf["w"], let h = lf["h"] else { continue }
    let conf = (it["conf"] as? NSNumber)?.doubleValue ?? 1.0
    lines.append(LineBox(text: txt, conf: conf, x: Double(x), y: Double(y), w: Double(w), h: Double(max(1, h))))
  }
  guard !lines.isEmpty else { return [] }
  lines.sort { a, b in abs(a.y - b.y) > max(4.0, min(a.h, b.h) * 0.45) ? a.y < b.y : a.x < b.x }

  let heights = lines.map { $0.h }.sorted()
  let medH = max(8.0, heights[heights.count / 2])
  let wLog = max(1.0, Double(winFrame.width))
  let hLog = max(1.0, Double(winFrame.height))
  let maxGapY = max(12.0, medH * 1.55)
  let maxLeftDrift = max(56.0, wLog * 0.22)

  var clusters: [[LineBox]] = []
  for ln in lines {
    var bestIdx = -1
    var bestScore = Double.greatestFiniteMagnitude
    for (ci, cl) in clusters.enumerated() {
      guard let last = cl.last else { continue }
      let clMinX = cl.map { $0.x }.min() ?? last.x
      let clMaxX = cl.map { $0.x + $0.w }.max() ?? (last.x + last.w)
      let sameRow = abs((ln.y + ln.h * 0.5) - (last.y + last.h * 0.5)) <= max(6.0, min(ln.h, last.h) * 0.55)
      if sameRow {
        let hGap = ln.x - (last.x + last.w)
        if hGap >= -8.0 && hGap <= max(28.0, medH * 2.2) {
          let sc = abs(hGap)
          if sc < bestScore { bestScore = sc; bestIdx = ci }
        }
        continue
      }
      let vGap = ln.y - (last.y + last.h)
      let alignedLeft = abs(ln.x - clMinX) <= maxLeftDrift
      let horizOverlap = min(ln.x + ln.w, clMaxX) - max(ln.x, clMinX) > -20.0
      if vGap >= -4.0 && vGap <= maxGapY && alignedLeft && horizOverlap {
        let sc = abs(vGap) + abs(ln.x - clMinX) * 0.25
        if sc < bestScore { bestScore = sc; bestIdx = ci }
      }
    }
    if bestIdx >= 0 {
      clusters[bestIdx].append(ln)
    } else {
      clusters.append([ln])
    }
  }

  var out: [[String: Any]] = []
  for (idx, cl) in clusters.enumerated() {
    let minX = cl.map { $0.x }.min() ?? 0
    let minY = cl.map { $0.y }.min() ?? 0
    let maxX = cl.map { $0.x + $0.w }.max() ?? 1
    let maxY = cl.map { $0.y + $0.h }.max() ?? 1
    let lw = max(1.0, maxX - minX)
    let lh = max(1.0, maxY - minY)
    let cx = minX + lw * 0.5
    let cy = minY + lh * 0.5
    let texts = cl.map { $0.text }
    let avgConf = cl.map { $0.conf }.reduce(0.0, +) / Double(cl.count)
    out.append([
      "i": idx,
      "text": texts.joined(separator: " "),
      "lines": texts,
      "line_count": cl.count,
      "conf": (avgConf * 1000).rounded() / 1000,
      "local_frame": ["x": Int(minX.rounded()), "y": Int(minY.rounded()), "w": Int(lw.rounded()), "h": Int(lh.rounded())],
      "frame": [
        "x": Int((Double(winFrame.minX) + minX).rounded()),
        "y": Int((Double(winFrame.minY) + minY).rounded()),
        "w": Int(lw.rounded()), "h": Int(lh.rounded())
      ],
      "cx": Int(cx.rounded()),
      "cy": Int(cy.rounded()),
      "rx": ((cx / wLog) * 10000).rounded() / 10000,
      "ry": ((cy / hLog) * 10000).rounded() / 10000
    ])
  }
  return out
}

func runWindowVisionOCR(cgImage: CGImage, winFrame: CGRect, languages: [String], accurate: Bool, minConf: Float, query: String, roi: CGRect? = nil) -> (items: [[String: Any]], ocrImageSize: [Int]) {
  let prep = cropAndBoostForOcr(cgImage, roi: roi, accurate: accurate)
  let req = VNRecognizeTextRequest()
  if #available(macOS 13.0, *) {
    req.revision = VNRecognizeTextRequestRevision3
  }
  req.recognitionLevel = accurate ? .accurate : .fast
  req.usesLanguageCorrection = true
  req.automaticallyDetectsLanguage = false
  req.recognitionLanguages = resolveOcrLanguages(languages, req: req)
  let handler = VNImageRequestHandler(cgImage: prep.image, options: [:])
  do {
    try handler.perform([req])
  } catch {
    return ([], [prep.image.width, prep.image.height])
  }
  let rBox = prep.appliedRoi
  let obsList = req.results ?? []
  var raw: [(ry: Double, rx: Double, item: [String: Any])] = []
  for obs in obsList {
    guard let top = obs.topCandidates(1).first, top.confidence >= minConf else { continue }
    let txt = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
    if txt.isEmpty { continue }
    if !query.isEmpty && !txt.localizedCaseInsensitiveContains(query) { continue }
    let bb = obs.boundingBox
    // Map normalized ROI coordinates back into FULL-WINDOW normalized [0..1] coordinates!
    let rx = Double(rBox.minX) + Double(bb.minX) * Double(rBox.width)
    let ry = Double(rBox.minY) + Double(1.0 - bb.maxY) * Double(rBox.height)
    let rw = Double(bb.width) * Double(rBox.width)
    let rh = Double(bb.height) * Double(rBox.height)
    let lx = rx * Double(winFrame.width)
    let ly = ry * Double(winFrame.height)
    let lw = rw * Double(winFrame.width)
    let lh = rh * Double(winFrame.height)
    let cx = lx + lw * 0.5
    let cy = ly + lh * 0.5
    let crx = rx + rw * 0.5
    let cry = ry + rh * 0.5
    let item: [String: Any] = [
      "text": txt,
      "conf": (Double(top.confidence) * 1000).rounded() / 1000,
      "local_frame": [
        "x": Int(lx.rounded()), "y": Int(ly.rounded()),
        "w": max(1, Int(lw.rounded())), "h": max(1, Int(lh.rounded()))
      ],
      "frame": [
        "x": Int((Double(winFrame.minX) + lx).rounded()),
        "y": Int((Double(winFrame.minY) + ly).rounded()),
        "w": max(1, Int(lw.rounded())),
        "h": max(1, Int(lh.rounded()))
      ],
      "cx": Int(cx.rounded()),
      "cy": Int(cy.rounded()),
      "rx": (crx * 10000).rounded() / 10000,
      "ry": (cry * 10000).rounded() / 10000
    ]
    raw.append((cry, crx, item))
  }
  // Reading order: top-to-bottom bands (~2.5% window height), then left-to-right
  raw.sort { a, b in
    let bandA = Int((a.ry * 40.0).rounded())
    let bandB = Int((b.ry * 40.0).rounded())
    return bandA != bandB ? bandA < bandB : a.rx < b.rx
  }
  let sorted = raw.enumerated().map { idx, entry -> [String: Any] in
    var it = entry.item
    it["i"] = idx
    return it
  }
  return (sorted, [prep.image.width, prep.image.height])
}

// Local Apple Silicon Unlabeled Icon / Salient Affordance Detector (~15-30ms via VNDetectContoursRequest)
// Finds compact non-text clickable icons (close X, search glass, heart, back arrow, menu dots) with exact (cx, cy, rx, ry)!
func detectVisualIcons(cgImage: CGImage, winFrame: CGRect, existingTextBoxes: [CGRect], startIndex: Int) -> [[String: Any]] {
  let req = VNDetectContoursRequest()
  req.contrastAdjustment = 1.6
  req.detectsDarkOnLight = true
  req.maximumImageDimension = 512
  let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
  do { try handler.perform([req]) } catch { return [] }
  guard let obs = req.results?.first else { return [] }

  var candidates: [CGRect] = []
  let wLog = Double(winFrame.width), hLog = Double(winFrame.height)
  guard wLog > 40, hLog > 40 else { return [] }

  func visit(_ c: VNContour, depth: Int) {
    let bb = c.normalizedPath.boundingBox
    let rw = Double(bb.width), rh = Double(bb.height)
    let lw = rw * wLog, lh = rh * hLog
    // Compact clickable icon affordance range: 14..68 logical pts, roughly square/pill (aspect 0.45..2.3)
    if lw >= 14 && lw <= 68 && lh >= 14 && lh <= 68 {
      let aspect = lw / max(1.0, lh)
      if aspect >= 0.45 && aspect <= 2.3 {
        let rx = Double(bb.minX)
        let ry = Double(1.0 - bb.maxY)
        let r = CGRect(x: rx, y: ry, width: rw, height: rh)
        candidates.append(r)
      }
    }
    if depth < 2 {
      for child in c.childContours.prefix(40) { visit(child, depth: depth + 1) }
    }
  }
  for top in obs.topLevelContours.prefix(160) { visit(top, depth: 0) }

  // Filter out boxes overlapping OCR text and deduplicate concentric/nearby contours
  var kept: [CGRect] = []
  for r in candidates {
    let rArea = max(1e-6, Double(r.width * r.height))
    let overlapsText = existingTextBoxes.contains { tb in
      let inter = r.intersection(tb)
      if inter.isNull { return false }
      return Double(inter.width * inter.height) / rArea > 0.30
    }
    if overlapsText { continue }
    let rCx = r.midX, rCy = r.midY
    let dup = kept.contains { k in
      let inter = r.intersection(k)
      let iArea = inter.isNull ? 0.0 : Double(inter.width * inter.height)
      let minA = min(rArea, max(1e-6, Double(k.width * k.height)))
      return (iArea / minA > 0.45) || (hypot(Double(rCx - k.midX) * wLog, Double(rCy - k.midY) * hLog) < 16.0)
    }
    if !dup { kept.append(r) }
  }

  // Sort reading order and label with clean geometric region hints (100% generic, zero hardcode)
  kept.sort { a, b in
    let ba = Int((Double(a.midY) * 24.0).rounded()), bb = Int((Double(b.midY) * 24.0).rounded())
    return ba != bb ? ba < bb : a.midX < b.midX
  }
  var out: [[String: Any]] = []
  for (offset, r) in kept.prefix(24).enumerated() {
    let lx = Double(r.minX) * wLog, ly = Double(r.minY) * hLog
    let lw = Double(r.width) * wLog, lh = Double(r.height) * hLog
    let cx = lx + lw * 0.5, cy = ly + lh * 0.5
    let crx = Double(r.midX), cry = Double(r.midY)
    let vBand = cry < 0.22 ? "top" : (cry > 0.80 ? "bottom" : "mid")
    let hBand = crx < 0.28 ? "left" : (crx > 0.72 ? "right" : "center")
    let hint = "icon_\(vBand)_\(hBand)_\(offset + 1)"
    out.append([
      "i": startIndex + offset,
      "kind": "icon",
      "region": "\(vBand)_\(hBand)",
      "label": hint,
      "local_frame": ["x": Int(lx.rounded()), "y": Int(ly.rounded()), "w": max(1, Int(lw.rounded())), "h": max(1, Int(lh.rounded()))],
      "frame": [
        "x": Int((Double(winFrame.minX) + lx).rounded()),
        "y": Int((Double(winFrame.minY) + ly).rounded()),
        "w": max(1, Int(lw.rounded())), "h": max(1, Int(lh.rounded()))
      ],
      "cx": Int(cx.rounded()), "cy": Int(cy.rounded()),
      "rx": (crx * 10000).rounded() / 10000, "ry": (cry * 10000).rounded() / 10000
    ])
  }
  return out
}

// MARK: - 60 FPS Hardware VideoToolbox Recorder (Window or Virtual Display via SCStream + AVAssetWriter)
final class VideoRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
  let idKey: String
  let path: String
  let fps: Int
  let queue: DispatchQueue
  var stream: SCStream?
  var writer: AVAssetWriter?
  var input: AVAssetWriterInput?
  var adaptor: AVAssetWriterInputPixelBufferAdaptor?
  var started = false
  var firstPts: CMTime = .invalid
  var lastPts: CMTime = .invalid
  var framesWritten = 0
  var width = 0, height = 0

  init(idKey: String, path: String, fps: Int) {
    self.idKey = idKey; self.path = path; self.fps = fps
    self.queue = DispatchQueue(label: "river.rec.\(idKey)", qos: .userInitiated)
    super.init()
  }

  func startWindow(wid: CGWindowID, scale: Double = 1.0) async -> [String: Any] {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
      guard let w = content.windows.first(where: { $0.windowID == wid }) else {
        return ["ok": false, "error": "window \(wid) not found"]
      }
      var rw = Int(w.frame.width * scale), rh = Int(w.frame.height * scale)
      rw &= ~1; rh &= ~1
      return try await startWithFilter(SCContentFilter(desktopIndependentWindow: w), w: rw, h: rh)
    } catch { return ["ok": false, "error": error.localizedDescription] }
  }

  func startDisplay(displayID: CGDirectDisplayID, maxWidth: Int = 2560, cropRect: CGRect? = nil) async -> [String: Any] {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
      guard let d = content.displays.first(where: { $0.displayID == displayID }) else {
        return ["ok": false, "error": "display \(displayID) not found"]
      }
      let srcW: Double = cropRect != nil ? Double(cropRect!.width) : Double(d.width)
      let srcH: Double = cropRect != nil ? Double(cropRect!.height) : Double(d.height)
      let k = srcW > Double(maxWidth) ? Double(maxWidth) / srcW : 1.0
      var rw = Int(srcW * k), rh = Int(srcH * k)
      rw &= ~1; rh &= ~1
      return try await startWithFilter(SCContentFilter(display: d, excludingWindows: []), w: rw, h: rh, sourceRect: cropRect)
    } catch { return ["ok": false, "error": error.localizedDescription] }
  }

  private func startWithFilter(_ filter: SCContentFilter, w: Int, h: Int, sourceRect: CGRect? = nil) async throws -> [String: Any] {
    self.width = max(16, w); self.height = max(16, h)
    try? FileManager.default.removeItem(atPath: path)
    let url = URL(fileURLWithPath: path)
    let aw = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: width, AVVideoHeightKey: height,
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: 10_000_000,
        AVVideoExpectedSourceFrameRateKey: fps,
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel
      ]
    ]
    let inp = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    inp.expectsMediaDataInRealTime = true
    let attrs: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: width,
      kCVPixelBufferHeightKey as String: height
    ]
    let adp = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: inp, sourcePixelBufferAttributes: attrs)
    aw.add(inp)
    aw.startWriting()
    self.writer = aw; self.input = inp; self.adaptor = adp

    let cfg = SCStreamConfiguration()
    cfg.width = width; cfg.height = height
    if let r = sourceRect { cfg.sourceRect = r }
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, min(120, fps))))
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.queueDepth = 6
    cfg.showsCursor = false
    cfg.capturesAudio = false
    let s = SCStream(filter: filter, configuration: cfg, delegate: self)
    try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    try await s.startCapture()
    self.stream = s
    return ["ok": true, "rec_id": idKey, "path": path, "w": width, "h": height, "fps": fps]
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sb.isValid else { return }
    if let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
       let raw = arr.first?[.status] as? Int, let st = SCFrameStatus(rawValue: raw), st != .complete { return }
    guard let pb = CMSampleBufferGetImageBuffer(sb), let aw = writer, let inp = input, let adp = adaptor else { return }
    let pts = CMSampleBufferGetPresentationTimeStamp(sb)
    if !started {
      aw.startSession(atSourceTime: pts)
      firstPts = pts
      started = true
    }
    if inp.isReadyForMoreMediaData && (lastPts == .invalid || CMTimeCompare(pts, lastPts) > 0) {
      if adp.append(pb, withPresentationTime: pts) {
        lastPts = pts
        framesWritten += 1
      }
    }
  }

  func stop() async -> [String: Any] {
    if let s = stream { try? await s.stopCapture(); stream = nil }
    return await withCheckedContinuation { cont in
      queue.async {
        guard let aw = self.writer, let inp = self.input else {
          cont.resume(returning: ["ok": false, "error": "not writing"]); return
        }
        if !self.started {
          aw.cancelWriting()
          cont.resume(returning: ["ok": false, "error": "no frames captured", "frames": 0]); return
        }
        inp.markAsFinished()
        aw.finishWriting {
          let dur = (self.lastPts != .invalid && self.firstPts != .invalid) ? CMTimeGetSeconds(CMTimeSubtract(self.lastPts, self.firstPts)) : 0
          cont.resume(returning: ["ok": aw.status == .completed, "path": self.path, "frames": self.framesWritten,
                                  "duration_s": dur, "w": self.width, "h": self.height])
        }
      }
    }
  }
}

final class RecorderRegistry {
  private let lock = NSLock()
  private var map: [String: VideoRecorder] = [:]
  func set(_ k: String, _ r: VideoRecorder) { lock.lock(); defer { lock.unlock() }; map[k] = r }
  func remove(_ k: String) -> VideoRecorder? { lock.lock(); defer { lock.unlock() }; return map.removeValue(forKey: k) }
  func count() -> Int { lock.lock(); defer { lock.unlock() }; return map.count }
}
let recReg = RecorderRegistry()

// MARK: - System 0 Real-Time Game Reflex Engine (Kalman Predictor + Zero-Copy Metal)
struct TrackedState {
  var id: Int
  var x: Double
  var y: Double
  var vx: Double
  var vy: Double
  var lastSeenNs: UInt64
  var age: Int
}

final class ReflexController {
  let pid: Int32
  let wid: Int
  let actor: WindowActor
  let hub: WindowStreamHub
  let mode: String // "aim" or "dodge"
  let contentOffsetY: Double
  let roiX: Int, roiY: Int, roiW: Int, roiH: Int
  let scale: Double
  let leadMs: Double
  let clickCooldownMs: Double
  let uniforms: TargetDetectUniforms

  var tracks: [TrackedState] = []
  var nextTrackId = 1
  var shotTrackTimeNs: [Int: UInt64] = [:]
  var lastClickNs: UInt64 = 0
  var lastTargetHitPos: (Double, Double) = (-999, -999)
  var framesProcessed = 0
  var actionsFired = 0
  var latencySamplesMs: [Double] = []
  var gpuSamplesMs: [Double] = []
  var curDodgeX: Double
  var curDodgeY: Double
  let lock = NSLock()
  var active = true

  init(pid: Int32, wid: Int, hub: WindowStreamHub, cfg: [String: Any]) {
    self.pid = pid; self.wid = wid
    self.actor = actorPool.actor(pid: pid, wid: wid)
    self.hub = hub
    self.mode = cfg["mode"] as? String ?? "aim"
    self.contentOffsetY = (cfg["content_offset_y"] as? NSNumber)?.doubleValue ?? 0
    self.scale = (cfg["scale"] as? NSNumber)?.doubleValue ?? 1.0
    self.roiX = (cfg["roi_x"] as? NSNumber)?.intValue ?? 0
    self.roiY = (cfg["roi_y"] as? NSNumber)?.intValue ?? 0
    self.roiW = (cfg["roi_w"] as? NSNumber)?.intValue ?? 640
    self.roiH = (cfg["roi_h"] as? NSNumber)?.intValue ?? 480
    self.leadMs = (cfg["lead_ms"] as? NSNumber)?.doubleValue ?? 12.0
    self.clickCooldownMs = (cfg["click_cooldown_ms"] as? NSNumber)?.doubleValue ?? 22.0
    self.curDodgeX = Double(self.roiW) * 0.5 / self.scale
    self.curDodgeY = Double(self.roiH) * 0.5 / self.scale

    func rgbf(_ key: String, _ def: [Float]) -> [Float] {
      if let arr = cfg[key] as? [NSNumber], arr.count == 6 { return arr.map { $0.floatValue } }
      return def
    }
    // Default signatures: Target = bright cyan/green, Hazard = bright red/orange, Player = bright yellow/blue
    let t = rgbf("target_rgb", [0.0, 0.35, 0.72, 1.0, 0.72, 1.0])
    let h = rgbf("hazard_rgb", [0.75, 1.0, 0.0, 0.45, 0.0, 0.35])
    let p = rgbf("player_rgb", [0.80, 1.0, 0.75, 1.0, 0.0, 0.35])
    self.uniforms = TargetDetectUniforms(
      width: UInt32(Double(roiX + roiW)), height: UInt32(Double(roiY + roiH)),
      roiX: UInt32(roiX), roiY: UInt32(roiY), roiW: UInt32(roiW), roiH: UInt32(roiH),
      targetMinR: t[0], targetMaxR: t[1], targetMinG: t[2], targetMaxG: t[3], targetMinB: t[4], targetMaxB: t[5],
      hazardMinR: h[0], hazardMaxR: h[1], hazardMinG: h[2], hazardMaxG: h[3], hazardMinB: h[4], hazardMaxB: h[5],
      playerMinR: p[0], playerMaxR: p[1], playerMinG: p[2], playerMaxG: p[3], playerMinB: p[4], playerMaxB: p[5]
    )
  }

  func attach() {
    let fCached = actor.frame(refresh: true)
    hub.lock.lock()
    hub.frameCallback = { [weak self] pb, arrivalNs in
      self?.onFrame(pb, arrivalNs: arrivalNs, winFrame: fCached)
    }
    hub.lock.unlock()
  }

  func detach() -> [String: Any] {
    hub.lock.lock()
    hub.frameCallback = nil
    hub.lock.unlock()
    lock.lock(); defer { lock.unlock() }
    active = false
    let sortedLat = latencySamplesMs.sorted()
    let sortedGpu = gpuSamplesMs.sorted()
    func pct(_ a: [Double], _ p: Double) -> Double {
      guard !a.isEmpty else { return 0 }
      return a[min(a.count - 1, Int(Double(a.count) * p))]
    }
    return [
      "ok": true, "mode": mode, "frames": framesProcessed, "actions": actionsFired,
      "latency_p50_ms": pct(sortedLat, 0.50), "latency_p95_ms": pct(sortedLat, 0.95), "latency_p99_ms": pct(sortedLat, 0.99),
      "gpu_p50_ms": pct(sortedGpu, 0.50), "gpu_p95_ms": pct(sortedGpu, 0.95)
    ]
  }

  private func updateTracks(_ blobs: [MetalVisionEngine.DetectedBlob], nowNs: UInt64, matchRadius: Double = 90.0) {
    // Alpha-Beta Kalman filter (optimal constant-velocity tracker for 120Hz moving targets/bullets)
    let alpha = 0.72, beta = 0.45
    var used = Set<Int>()
    var updated: [TrackedState] = []
    for b in blobs {
      let bx = b.x / scale, by = b.y / scale
      var bestIdx = -1, bestDist = matchRadius
      for (i, tr) in tracks.enumerated() where !used.contains(i) {
        let dt = max(0.002, min(0.15, Double(nowNs &- tr.lastSeenNs) / 1e9))
        let px = tr.x + tr.vx * dt, py = tr.y + tr.vy * dt
        let d = hypot(bx - px, by - py)
        if d < bestDist { bestDist = d; bestIdx = i }
      }
      if bestIdx >= 0 {
        used.insert(bestIdx)
        let tr = tracks[bestIdx]
        let dt = max(0.002, min(0.15, Double(nowNs &- tr.lastSeenNs) / 1e9))
        let px = tr.x + tr.vx * dt, py = tr.y + tr.vy * dt
        let rx = bx - px, ry = by - py
        let nx = px + alpha * rx, ny = py + alpha * ry
        let nvx = tr.vx + (beta / dt) * rx, nvy = tr.vy + (beta / dt) * ry
        updated.append(TrackedState(id: tr.id, x: nx, y: ny, vx: nvx, vy: nvy, lastSeenNs: nowNs, age: tr.age + 1))
      } else {
        updated.append(TrackedState(id: nextTrackId, x: bx, y: by, vx: 0, vy: 0, lastSeenNs: nowNs, age: 1))
        nextTrackId += 1
      }
    }
    tracks = updated
  }

  private func onFrame(_ pb: CVPixelBuffer, arrivalNs: UInt64, winFrame: CGRect?) {
    guard active, let eng = metalEngine, let tex = eng.zeroCopyTexture(from: pb), let wf = winFrame ?? actor.frame() else { return }
    var u = uniforms
    u.width = UInt32(tex.width)
    u.height = UInt32(tex.height)
    let res = eng.detectEntities(in: tex, uniforms: u)
    let now = nowNanos()

    let logicalW = Double(roiW) / scale
    let logicalH = Double(roiH) / scale

    if mode == "aim" {
      // Tight 32px association radius (max real 120Hz motion is ~3.8 px/frame -> 9x fewer respawn ID collisions)
      updateTracks(res.targets, nowNs: now, matchRadius: 32.0)
      // Prune shotTrackTimeNs entries that left screen OR aged past in-flight compositor round-trip (55 ms)
      let liveIds = Set(tracks.map { $0.id })
      shotTrackTimeNs = shotTrackTimeNs.filter { id, ts in
        liveIds.contains(id) && (now &- ts) < 55_000_000
      }
      // Pick any live target not currently awaiting in-flight hit resolution
      if let best = tracks.first(where: { shotTrackTimeNs[$0.id] == nil }) {
        // Predictive Kalman extrapolation with wall-bounce reflection (uses velocity when age >= 2, direct center on age == 1)
        let dtLead = best.age >= 2 ? ((Double(now &- arrivalNs) / 1e9) + (leadMs / 1000.0)) : 0.0
        var predX = best.x + best.vx * dtLead
        var predY = best.y + best.vy * dtLead
        let rMargin = 20.0
        if predX < rMargin { predX = rMargin + (rMargin - predX) }
        if predX > logicalW - rMargin { predX = (logicalW - rMargin) - (predX - (logicalW - rMargin)) }
        if predY < rMargin { predY = rMargin + (rMargin - predY) }
        if predY > logicalH - rMargin { predY = (logicalH - rMargin) - (predY - (logicalH - rMargin)) }
        predX = max(rMargin, min(logicalW - rMargin, predX))
        predY = max(rMargin, min(logicalH - rMargin, predY))
        let lx = Double(roiX) / scale + predX
        let ly = contentOffsetY + Double(roiY) / scale + predY
        _ = actor.postPointer(.mouseMoved, localX: lx, localY: ly, frame: wf)
        _ = actor.postPointer(.leftMouseDown, localX: lx, localY: ly, frame: wf)
        _ = actor.postPointer(.leftMouseUp, localX: lx, localY: ly, frame: wf)
        shotTrackTimeNs[best.id] = now
        lastClickNs = now
        lastTargetHitPos = (predX, predY)
        actionsFired += 1
      }
    } else if mode == "dodge" {
      updateTracks(res.hazards, nowNs: now)
      if let pl = res.player {
        curDodgeX = pl.x / scale
        curDodgeY = pl.y / scale
      }
      // Potential-field evasion using Kalman-predicted hazard trajectories (0..0.42s lookahead!)
      let margin = 38.0
      let cx = logicalW * 0.5, cy = logicalH * 0.5
      var bestX = curDodgeX, bestY = curDodgeY, bestScore = -1e9
      var candidates: [(Double, Double)] = [(curDodgeX, curDodgeY), (cx, cy)]
      for radius in [45.0, 95.0, 155.0] {
        for a in 0..<16 {
          let ang = Double(a) * (.pi * 2.0 / 16.0)
          candidates.append((curDodgeX + cos(ang) * radius, curDodgeY + sin(ang) * radius))
        }
      }
      for (candX0, candY0) in candidates {
        let candX = max(margin, min(logicalW - margin, candX0))
        let candY = max(margin, min(logicalH - margin, candY0))
        var minClearance = 1e9
        var threatPenalty = 0.0
        for tr in tracks {
          for horizon in [0.0, 0.04, 0.10, 0.18, 0.28, 0.40] {
            let hx = tr.x + tr.vx * horizon
            let hy = tr.y + tr.vy * horizon
            let d = hypot(candX - hx, candY - hy)
            if d < minClearance { minClearance = d }
            if d < 75.0 { threatPenalty += (75.0 - d) * (75.0 - d) }
          }
        }
        let centerDist = hypot(candX - cx, candY - cy)
        let moveCost = hypot(candX - curDodgeX, candY - curDodgeY)
        let score = min(minClearance, 180.0) * 6.0 - threatPenalty * 0.15 - centerDist * 0.08 - moveCost * 0.04
        if score > bestScore { bestScore = score; bestX = candX; bestY = candY }
      }
      curDodgeX = bestX; curDodgeY = bestY
      let lx = Double(roiX) / scale + bestX
      let ly = contentOffsetY + Double(roiY) / scale + bestY
      // Use non-coalescable leftMouseDown/Up steering so background AppKit window receives 100% of 120Hz evasion moves!
      _ = actor.postPointer(.leftMouseDown, localX: lx, localY: ly, frame: wf)
      _ = actor.postPointer(.leftMouseUp, localX: lx, localY: ly, frame: wf)
      actionsFired += 1
    }

    let totalMs = Double(nowNanos() &- arrivalNs) / 1e6
    lock.lock()
    framesProcessed += 1
    if latencySamplesMs.count < 20_000 { latencySamplesMs.append(totalMs) }
    if gpuSamplesMs.count < 20_000 { gpuSamplesMs.append(res.gpuMs) }
    lock.unlock()
  }
}

final class ReflexRegistry {
  private let lock = NSLock()
  private var map: [CGWindowID: ReflexController] = [:]
  func set(_ wid: CGWindowID, _ r: ReflexController) { lock.lock(); defer { lock.unlock() }; map[wid] = r }
  func remove(_ wid: CGWindowID) -> ReflexController? { lock.lock(); defer { lock.unlock() }; return map.removeValue(forKey: wid) }
  func count() -> Int { lock.lock(); defer { lock.unlock() }; return map.count }
}
let reflexReg = ReflexRegistry()

// MARK: - Live AX Shadow Tree (< 2 ms delta observe backed by AXObserver)
struct ShadowNode {
  var key: String
  var role: String
  var title: String
  var value: String
  var x: Int
  var y: Int
  var w: Int
  var h: Int
  var gen: Int
}

final class LiveAXShadow {
  let pid: Int32
  let appEl: AXUIElement
  var observer: AXObserver?
  let lock = NSLock()
  var nodes: [String: ShadowNode] = [:]
  var gen: Int = 0
  var lastEvents: Int = 0
  var dirty = false

  init(pid: Int32) {
    self.pid = pid
    self.appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 1.0)
    AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  }

  private func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
  }
  private func str(_ e: AXUIElement, _ name: String) -> String {
    guard let v = attr(e, name) else { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
  }
  private func rect(_ e: AXUIElement) -> (Int, Int, Int, Int) {
    var p = CGPoint.zero, z = CGSize.zero
    if let pv = attr(e, kAXPositionAttribute), CFGetTypeID(pv) == AXValueGetTypeID() { AXValueGetValue(pv as! AXValue, .cgPoint, &p) }
    if let zv = attr(e, kAXSizeAttribute), CFGetTypeID(zv) == AXValueGetTypeID() { AXValueGetValue(zv as! AXValue, .cgSize, &z) }
    return (Int(p.x), Int(p.y), Int(z.width), Int(z.height))
  }

  func initialWalk(maxNodes: Int = 400) -> Double {
    let t0 = nowNanos()
    var collected: [String: ShadowNode] = [:]
    let nextGen: Int = { lock.lock(); defer { lock.unlock() }; gen += 1; return gen }()
    let wins = (attr(appEl, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    var queue: [(AXUIElement, String, Int)] = wins.enumerated().map { ($0.element, "w\($0.offset)", 0) }
    var seen = 0
    while !queue.isEmpty && seen < maxNodes {
      let (el, path, d) = queue.removeFirst(); seen += 1
      let role = str(el, kAXRoleAttribute)
      let title = str(el, kAXTitleAttribute)
      let desc = str(el, kAXDescriptionAttribute)
      let val = String(str(el, kAXValueAttribute).prefix(120))
      let r = rect(el)
      let label = title.isEmpty ? desc : title
      collected[path] = ShadowNode(key: path, role: role, title: label, value: val, x: r.0, y: r.1, w: r.2, h: r.3, gen: nextGen)
      if d < 10, let kids = attr(el, kAXChildrenAttribute) as? [AXUIElement] {
        for (idx, k) in kids.prefix(60).enumerated() {
          queue.append((k, "\(path).\(idx)", d + 1))
        }
      }
    }
    lock.lock()
    nodes = collected
    dirty = false
    lock.unlock()
    return Double(nowNanos() &- t0) / 1e6
  }

  func patchSingleElement(_ el: AXUIElement, note: String) {
    let role = str(el, kAXRoleAttribute)
    let title = str(el, kAXTitleAttribute)
    let desc = str(el, kAXDescriptionAttribute)
    let val = String(str(el, kAXValueAttribute).prefix(120))
    let r = rect(el)
    let label = title.isEmpty ? desc : title
    let key = "ev:\(role):\(label.isEmpty ? "\(r.0),\(r.1)" : label)"
    lock.lock()
    gen += 1
    lastEvents += 1
    nodes[key] = ShadowNode(key: key, role: role, title: label, value: val, x: r.0, y: r.1, w: r.2, h: r.3, gen: gen)
    lock.unlock()
  }

  func startObserver() -> Bool {
    let notes: [CFString] = [
      kAXValueChangedNotification as CFString, kAXTitleChangedNotification as CFString,
      "AXLayoutChanged" as CFString, kAXCreatedNotification as CFString,
      kAXFocusedUIElementChangedNotification as CFString, kAXWindowMovedNotification as CFString,
      kAXWindowResizedNotification as CFString
    ]
    let refcon = Unmanaged.passUnretained(self).toOpaque()
    var obs: AXObserver?
    let cb: AXObserverCallbackWithInfo = { _, el, note, _, ctx in
      guard let ctx else { return }
      let me = Unmanaged<LiveAXShadow>.fromOpaque(ctx).takeUnretainedValue()
      me.patchSingleElement(el, note: note as String)
    }
    guard AXObserverCreateWithInfoCallback(pid, cb, &obs) == .success, let o = obs else { return false }
    for n in notes {
      if let add = axAddRemote { _ = add(o, appEl, n, refcon) } else { _ = AXObserverAddNotification(o, appEl, n, refcon) }
    }
    DispatchQueue.main.async {
      CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(o), .defaultMode)
    }
    self.observer = o
    return true
  }

  func readDelta(sinceGen: Int) -> [String: Any] {
    let t0 = nowNanos()
    lock.lock()
    let curGen = gen
    let evs = lastEvents
    let total = nodes.count
    let changed = nodes.values.filter { $0.gen > sinceGen }.map { n -> [String: Any] in
      ["k": n.key, "r": n.role, "t": n.title, "v": n.value, "f": [n.x, n.y, n.w, n.h], "g": n.gen]
    }
    lock.unlock()
    let ms = Double(nowNanos() &- t0) / 1e6
    return ["ok": true, "pid": Int(pid), "gen": curGen, "total_nodes": total, "delta_count": changed.count,
            "observer_events": evs, "read_ms": ms, "delta": changed]
  }
}

final class AXShadowRegistry {
  private let lock = NSLock()
  private var map: [Int32: LiveAXShadow] = [:]
  func watch(pid: Int32) -> [String: Any] {
    lock.lock()
    let existing = map[pid]
    lock.unlock()
    if let e = existing {
      return ["ok": true, "pid": Int(pid), "already": true, "gen": e.gen]
    }
    let sh = LiveAXShadow(pid: pid)
    let walkMs = sh.initialWalk()
    let obsOk = sh.startObserver()
    lock.lock(); map[pid] = sh; lock.unlock()
    return ["ok": true, "pid": Int(pid), "walk_ms": walkMs, "observer": obsOk, "nodes": sh.nodes.count, "gen": sh.gen]
  }
  func read(pid: Int32, sinceGen: Int) -> [String: Any] {
    lock.lock(); let sh = map[pid]; lock.unlock()
    guard let sh else { return ["ok": false, "error": "pid \(pid) not watched; call ax_watch first"] }
    return sh.readDelta(sinceGen: sinceGen)
  }
}
let axReg = AXShadowRegistry()

// MARK: - Command Dispatcher (Non-blocking — immediately routes to per-window actors!)
func dispatchCommand(_ req: [String: Any]) {
  let id = req["id"] ?? NSNull()
  let cmd = req["cmd"] as? String ?? ""
  let pid = Int32((req["pid"] as? NSNumber)?.intValue ?? 0)
  let wid = (req["window_id"] as? NSNumber)?.intValue ?? 0

  func reply(_ obj: [String: Any], t0: UInt64) {
    var out = obj
    out["id"] = id
    out["ms"] = Double(nowNanos() &- t0) / 1e6
    emit(out)
  }

  let t0 = nowNanos()

  switch cmd {
  case "ping":
    reply(["ok": true, "engine": "river-core-v2", "gpu": metalEngine?.device.name ?? "none",
           "skylight": skyPost != nil, "actors": actorPool.count(),
           "active_streams": streamReg.count(), "active_reflexes": reflexReg.count(),
           "active_recorders": recReg.count()], t0: t0)

  case "cursor":
    let c = cursorNow()
    reply(["ok": true, "x": Double(c.x), "y": Double(c.y), "front_pid": Int(frontmostPid())], t0: t0)

  case "bg_click":
    let actor = actorPool.actor(pid: pid, wid: wid)
    let hasScreen = (req["screen_x"] as? NSNumber) != nil && (req["screen_y"] as? NSNumber) != nil
    let rawX = (req["screen_x"] as? NSNumber)?.doubleValue ?? (req["x"] as? NSNumber)?.doubleValue ?? 0
    let rawY = (req["screen_y"] as? NSNumber)?.doubleValue ?? (req["y"] as? NSNumber)?.doubleValue ?? 0
    let btnStr = (req["button"] as? String ?? "left").lowercased()
    let isRight = btnStr == "right"
    let clicks = max(1, min(3, (req["clicks"] as? NSNumber)?.intValue ?? 1))
    let holdMs = max(0, min(5_000, (req["hold_ms"] as? NSNumber)?.intValue ?? 0))
    let paceUs = holdMs > 0 ? UInt64(holdMs) &* 1_000 : UInt64((req["pace_us"] as? NSNumber)?.intValue ?? 8000)
    let mods = req["mods"] as? [String] ?? []
    var flags: CGEventFlags = []
    for m in mods {
      switch m.lowercased() {
      case "cmd", "command", "meta": flags.insert(.maskCommand)
      case "shift": flags.insert(.maskShift)
      case "alt", "option", "opt": flags.insert(.maskAlternate)
      case "ctrl", "control": flags.insert(.maskControl)
      default: break
      }
    }
    actor.queue.async {
      guard let f = actor.frame(refresh: (req["refresh"] as? Bool) ?? hasScreen) else {
        reply(["ok": false, "error": "window not found"], t0: t0); return
      }
      let lx = hasScreen ? (rawX - Double(f.minX)) : rawX
      let ly = hasScreen ? (rawY - Double(f.minY)) : rawY
      let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
      let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
      let btn: CGMouseButton = isRight ? .right : .left
      _ = actor.postPointer(.mouseMoved, localX: lx, localY: ly, button: btn, clickState: 0, pressure: 0, flags: flags, frame: f)
      var allOk = true
      for c in 1...clicks {
        let ok1 = actor.postPointer(downType, localX: lx, localY: ly, button: btn, clickState: Int64(c), flags: flags, frame: f)
        if paceUs > 0 { machWaitMicros(paceUs) }
        let ok2 = actor.postPointer(upType, localX: lx, localY: ly, button: btn, clickState: Int64(c), pressure: 0, flags: flags, frame: f)
        allOk = allOk && ok1 && ok2
        if c < clicks { machWaitMicros(25_000) }
      }
      reply(["ok": allOk, "pid": Int(pid), "wid": wid, "local": [lx, ly], "button": isRight ? "right" : "left", "clicks": clicks, "hold_ms": holdMs, "mods": mods], t0: t0)
    }

  case "bg_move":
    let actor = actorPool.actor(pid: pid, wid: wid)
    let x = (req["x"] as? NSNumber)?.doubleValue ?? 0
    let y = (req["y"] as? NSNumber)?.doubleValue ?? 0
    actor.queue.async {
      guard let f = actor.frame() else { reply(["ok": false, "error": "window not found"], t0: t0); return }
      let ok = actor.postPointer(.mouseMoved, localX: x, localY: y, frame: f)
      reply(["ok": ok], t0: t0)
    }

  case "bg_text":
    let actor = actorPool.actor(pid: pid, wid: wid)
    let text = req["text"] as? String ?? ""
    let paceUs = UInt64((req["pace_us"] as? NSNumber)?.intValue ?? 0)
    actor.queue.async {
      let n = actor.postUnicodeText(text, paceUs: paceUs)
      reply(["ok": true, "chars": n, "clipboard_touched": false], t0: t0)
    }

  case "bg_key":
    // Universal SkyLight virtual key press (supports cmd/shift/alt/ctrl modifiers, zero global focus hijack!)
    let actor = actorPool.actor(pid: pid, wid: wid)
    let code = CGKeyCode((req["key_code"] as? NSNumber)?.intValue ?? 0)
    let mods = req["mods"] as? [String] ?? []
    let holdUs = UInt64((req["hold_us"] as? NSNumber)?.intValue ?? 8000)
    var flags: CGEventFlags = []
    for m in mods {
      switch m.lowercased() {
      case "cmd", "command": flags.insert(.maskCommand)
      case "shift": flags.insert(.maskShift)
      case "alt", "option": flags.insert(.maskAlternate)
      case "ctrl", "control": flags.insert(.maskControl)
      default: break
      }
    }
    actor.queue.async {
      let ok1 = actor.postKey(code: code, flags: flags, keyDown: true)
      if holdUs > 0 { machWaitMicros(holdUs) }
      let ok2 = actor.postKey(code: code, flags: flags, keyDown: false)
      reply(["ok": ok1 && ok2, "key_code": Int(code)], t0: t0)
    }

  case "roi_diff_verify":
    // Zero-copy Verify-After-Action on active SCStream CVPixelBuffer (< 0.5ms)
    let roi = req["roi"] as? [NSNumber] ?? []
    let saveBase = (req["save_baseline"] as? Bool) ?? false
    let thresh = (req["threshold"] as? NSNumber)?.intValue ?? 15
    let minPixels = (req["min_pixels"] as? NSNumber)?.intValue ?? 5
    DispatchQueue.global(qos: .userInteractive).async {
      guard roi.count == 4, let hub = streamReg.get(CGWindowID(wid)) else {
        reply(["ok": false, "error": "roi [x,y,w,h] and active stream required"], t0: t0); return
      }
      let (pb, _, fc) = hub.snapshotBuffer()
      guard let buf = pb,
            let cur = samplePixelBufferROI(buf, x: roi[0].intValue, y: roi[1].intValue, w: roi[2].intValue, h: roi[3].intValue) else {
        reply(["ok": false, "error": "no frame yet (frames=\(fc))"], t0: t0); return
      }
      if saveBase {
        streamReg.setBaseline(CGWindowID(wid), x: roi[0].intValue, y: roi[1].intValue, w: cur.w, h: cur.h, rgb: cur.rgb)
        reply(["ok": true, "saved": true, "w": cur.w, "h": cur.h, "frames_seen": fc], t0: t0)
        return
      }
      guard let base = streamReg.getBaseline(CGWindowID(wid)) else {
        reply(["ok": false, "error": "no baseline saved; call with save_baseline:true first"], t0: t0); return
      }
      let d = diffROIRGB(base.rgb, cur.rgb, thresh: thresh)
      reply([
        "ok": true, "verified": d.changed >= minPixels,
        "changed_pixels": d.changed, "total_pixels": d.total,
        "changed_ratio": Double(d.changed) / Double(max(1, d.total)),
        "mean_delta_rgb": d.meanDelta, "frames_seen": fc
      ], t0: t0)
    }

  case "auto_pace_probe":
    // App-agnostic Closed-Loop Auto-Pacing Probe:
    // Tests fast coalesce_safe 2-pt vs Down->Drag->Up across cadences inside a canvas ROI,
    // reads real rendered pixels via Zero-Copy SCStream, and returns fastest zero-drop protocol!
    let actor = actorPool.actor(pid: pid, wid: wid)
    let rx = (req["x"] as? NSNumber)?.doubleValue ?? 200
    let ry = (req["y"] as? NSNumber)?.doubleValue ?? 200
    let rw = (req["w"] as? NSNumber)?.doubleValue ?? 120
    let scale = (req["scale"] as? NSNumber)?.doubleValue ?? 1.0
    actor.queue.async {
      guard let hub = streamReg.get(CGWindowID(wid)), let f = actor.frame(refresh: true) else {
        reply(["ok": false, "error": "stream and window required"], t0: t0); return
      }
      func snapMidRow(_ yLog: Double) -> [UInt8]? {
        // Sample strictly the MIDDLE THIRD of the horizontal test stroke so a single dot at p0 NEVER falsely passes as a dragged line!
        let (pb, _, _) = hub.snapshotBuffer()
        guard let buf = pb else { return nil }
        return samplePixelBufferROI(
          buf,
          x: Int((rx + rw * 0.32) * scale), y: Int((yLog - 10) * scale),
          w: Int((rw * 0.36) * scale), h: Int(20 * scale)
        )?.rgb
      }
      // 1. Test coalesce_safe=true (2-pt Down->Up) on row 0 — verify ink actually spans the middle third!
      let y0 = ry
      let b0 = snapMidRow(y0)
      var fl0: [Float32] = [2.0, 2.0, Float32(rx), Float32(y0), 1.0, Float32(rx + rw), Float32(y0), 1.0]
      let d0 = Data(bytes: &fl0, count: fl0.count * 4)
      _ = actor.runBinaryStrokeBatch(data: d0, paceUs: 250, strokeGapUs: 250, coalesceSafe: true)
      machWaitMicros(160_000)
      let a0 = snapMidRow(y0)
      let diff0 = (b0 != nil && a0 != nil) ? diffROIRGB(b0!, a0!, thresh: 16).changed : 0
      let fast2PtWorks = diff0 >= Int(rw * 0.25 * scale)

      // 2. Test Down->Drag->Up across 5 speeds using ALTERNATING LEFT/RIGHT strokes separated by a clean center gap!
      // A tier ONLY passes if BOTH: (a) left+right ink rendered cleanly, AND (b) center gap has ~0 streak pixels!
      var trials: [[String: Any]] = [["mode": "coalesce_safe_2pt", "changed_px": diff0, "works": fast2PtWorks]]
      let tiers: [(String, UInt64, UInt64)] = [
        ("turbo",  180,  400),
        ("fast",   450, 1200),
        ("med",    900, 2600),
        ("clean", 1600, 4500),
        ("safe",  2600, 7000),
      ]
      var chosenPace: UInt64 = fast2PtWorks ? 180 : 2600
      var chosenGap: UInt64 = fast2PtWorks ? 200 : 7000
      var chosenSafe: Bool = fast2PtWorks
      var picked = fast2PtWorks

      let segW = rw * 0.30
      let rightX = rx + rw * 0.70
      let gapX = rx + rw * 0.38
      let gapW = rw * 0.24

      var trialData: [(mode: String, pace: UInt64, gap: UInt64, ink: Int, streak: Int, execMs: Double)] = []
      for (idx, tier) in tiers.enumerated() {
        let yBase = ry + Double(idx + 1) * 26.0
        let (pbB, _, _) = hub.snapshotBuffer()
        let beforeL = pbB.flatMap { samplePixelBufferROI($0, x: Int((rx + 4) * scale), y: Int((yBase - 4) * scale), w: Int((segW - 8) * scale), h: Int(22 * scale))?.rgb }
        let beforeGap = pbB.flatMap { samplePixelBufferROI($0, x: Int(gapX * scale), y: Int((yBase - 4) * scale), w: Int(gapW * scale), h: Int(22 * scale))?.rgb }
        var fl: [Float32] = []
        for k in 0..<4 {
          let yk = Float32(yBase + Double(k) * 4.0)
          fl.append(contentsOf: [2.0, 3.0, Float32(rx), yk, 1.0, Float32(rx + segW * 0.5), yk, 1.0, Float32(rx + segW), yk, 1.0])
          fl.append(contentsOf: [2.0, 3.0, Float32(rightX), yk, 1.0, Float32(rightX + segW * 0.5), yk, 1.0, Float32(rightX + segW), yk, 1.0])
        }
        let payload = Data(bytes: &fl, count: fl.count * 4)
        let r = actor.runBinaryStrokeBatch(data: payload, paceUs: tier.1, strokeGapUs: tier.2, coalesceSafe: false)
        machWaitMicros(240_000)
        let (pbA, _, _) = hub.snapshotBuffer()
        let afterL = pbA.flatMap { samplePixelBufferROI($0, x: Int((rx + 4) * scale), y: Int((yBase - 4) * scale), w: Int((segW - 8) * scale), h: Int(22 * scale))?.rgb }
        let afterGap = pbA.flatMap { samplePixelBufferROI($0, x: Int(gapX * scale), y: Int((yBase - 4) * scale), w: Int(gapW * scale), h: Int(22 * scale))?.rgb }
        let inkL = (beforeL != nil && afterL != nil) ? diffROIRGB(beforeL!, afterL!, thresh: 16).changed : 0
        let streakGap = (beforeGap != nil && afterGap != nil) ? diffROIRGB(beforeGap!, afterGap!, thresh: 16).changed : 9999
        trialData.append((tier.0, tier.1, tier.2, inkL, streakGap, r.elapsedMs))
      }
      // Compare each tier against the maximum clean ink density achieved across ALL speeds!
      // Automatically rejects fast tiers that silently drop strokes (e.g. 164px vs 1408px)!
      let maxCleanInk = trialData.filter { $0.streak <= 6 }.map { $0.ink }.max() ?? 0
      let minInkReq = max(Int(segW * 0.8 * scale), Int(Double(maxCleanInk) * 0.72))
      for t in trialData {
        let okTier = (t.ink >= minInkReq) && (t.streak <= 6) && (maxCleanInk > 0)
        trials.append(["mode": t.mode, "pace_us": t.pace, "gap_us": t.gap, "exec_ms": t.execMs,
                       "ink_px": t.ink, "gap_streak_px": t.streak, "ok": okTier])
        if !picked && okTier {
          chosenPace = t.pace; chosenGap = t.gap; chosenSafe = false; picked = true
        }
      }
      _ = f
      reply([
        "ok": true, "ink_detected": picked,
        "recommended_coalesce_safe": chosenSafe,
        "recommended_pace_us": chosenPace,
        "recommended_gap_us": chosenGap,
        "trials": trials
      ], t0: t0)
    }

  case "stroke_batch":
    // Accepts either base64 binary payload ("bin_b64") OR file path ("bin_path") containing packed Float32 stroke records!
    let actor = actorPool.actor(pid: pid, wid: wid)
    let paceUs = UInt64((req["pace_us"] as? NSNumber)?.intValue ?? 0)
    let gapUs = UInt64((req["stroke_gap_us"] as? NSNumber)?.intValue ?? 0)
    let coalesceSafe = (req["coalesce_safe"] as? Bool) ?? true
    actor.queue.async {
      var data: Data? = nil
      if let p = req["bin_path"] as? String { data = try? Data(contentsOf: URL(fileURLWithPath: p)) }
      else if let b64 = req["bin_b64"] as? String { data = Data(base64Encoded: b64) }
      guard let payload = data else { reply(["ok": false, "error": "bin_path or bin_b64 required"], t0: t0); return }
      let r = actor.runBinaryStrokeBatch(data: payload, paceUs: paceUs, strokeGapUs: gapUs, coalesceSafe: coalesceSafe)
      reply(["ok": true, "pid": Int(pid), "wid": wid, "strokes": r.strokes, "events": r.events, "exec_ms": r.elapsedMs], t0: t0)
    }

  case "stroke_interleave":
    // Contention-free multi-window round-robin stroke scheduler:
    // Eliminates macOS WindowServer CGS Mach mutex thrashing across N concurrent windows while advancing ALL N paintings simultaneously!
    guard let jobs = req["jobs"] as? [[String: Any]], !jobs.isEmpty else {
      reply(["ok": false, "error": "jobs array required"], t0: t0); return
    }
    let chunkSize = max(1, (req["chunk_strokes"] as? NSNumber)?.intValue ?? 16)
    let coalesceSafe = (req["coalesce_safe"] as? Bool) ?? true
    DispatchQueue.global(qos: .userInteractive).async {
      struct JobCursor {
        let actor: WindowActor
        let frame: CGRect
        let floats: [Float32]
        var idx: Int = 0
        var strokes: Int = 0
        var events: Int = 0
        var done: Bool = false
      }
      var cursors: [JobCursor] = []
      for j in jobs {
        let jp = Int32((j["pid"] as? NSNumber)?.intValue ?? 0)
        let jw = (j["window_id"] as? NSNumber)?.intValue ?? 0
        let path = j["bin_path"] as? String ?? ""
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else { continue }
        let act = actorPool.actor(pid: jp, wid: jw)
        guard let fr = act.frame(refresh: true) else { continue }
        let cnt = data.count / MemoryLayout<Float32>.size
        var arr = [Float32](repeating: 0, count: cnt)
        _ = arr.withUnsafeMutableBytes { data.copyBytes(to: $0) }
        cursors.append(JobCursor(actor: act, frame: fr, floats: arr))
      }
      let tStart = nowNanos()
      var activeCount = cursors.count
      while activeCount > 0 {
        for ci in 0..<cursors.count {
          if cursors[ci].done { continue }
          var ran = 0
          let f = cursors[ci].frame
          let act = cursors[ci].actor
          let buf = cursors[ci].floats
          let floatCount = buf.count
          var idx = cursors[ci].idx
          while ran < chunkSize && idx < floatCount {
            let op = Int(buf[idx]); idx += 1
            if op == 1 {
              guard idx + 2 < floatCount else { idx = floatCount; break }
              let x = Double(buf[idx]), y = Double(buf[idx + 1]), p = buf[idx + 2]; idx += 3
              act.eventSeq &+= 1; let evId = act.eventSeq
              _ = act.postPointer(.leftMouseDown, localX: x, localY: y, pressure: p, eventNum: evId, frame: f)
              _ = act.postPointer(.leftMouseUp, localX: x, localY: y, pressure: 0, eventNum: evId, frame: f)
              cursors[ci].events += 2; cursors[ci].strokes += 1; ran += 1
            } else if op == 2 {
              guard idx < floatCount else { idx = floatCount; break }
              let n = Int(buf[idx]); idx += 1
              guard n >= 1, idx + n * 3 <= floatCount else { idx = floatCount; break }
              let x0 = Double(buf[idx]), y0 = Double(buf[idx + 1]), p0 = buf[idx + 2]
              act.eventSeq &+= 1; let evId = act.eventSeq
              _ = act.postPointer(.leftMouseDown, localX: x0, localY: y0, pressure: p0, eventNum: evId, frame: f)
              cursors[ci].events += 1
              if n == 1 {
                _ = act.postPointer(.leftMouseUp, localX: x0, localY: y0, pressure: 0, eventNum: evId, frame: f)
                cursors[ci].events += 1
              } else if n == 2 && coalesceSafe {
                let x1 = Double(buf[idx + 3]), y1 = Double(buf[idx + 4]), p1 = buf[idx + 5]
                _ = act.postPointer(.leftMouseUp, localX: x1, localY: y1, pressure: p1, eventNum: evId, frame: f)
                cursors[ci].events += 1
              } else if n > 2 && coalesceSafe {
                let x1 = Double(buf[idx + 3]), y1 = Double(buf[idx + 4]), p1 = buf[idx + 5]
                _ = act.postPointer(.leftMouseUp, localX: x1, localY: y1, pressure: p1, eventNum: evId, frame: f)
                cursors[ci].events += 1
                for k in 2..<n {
                  let prevBase = idx + (k - 1) * 3
                  let base = idx + k * 3
                  let px = Double(buf[prevBase]), py = Double(buf[prevBase + 1]), pp = buf[prevBase + 2]
                  let xk = Double(buf[base]), yk = Double(buf[base + 1]), pk = buf[base + 2]
                  act.eventSeq &+= 1; let segId = act.eventSeq
                  _ = act.postPointer(.leftMouseDown, localX: px, localY: py, pressure: pp, eventNum: segId, frame: f)
                  _ = act.postPointer(.leftMouseUp, localX: xk, localY: yk, pressure: pk, eventNum: segId, frame: f)
                  cursors[ci].events += 2
                }
              } else {
                for k in 1..<n {
                  let base = idx + k * 3
                  let xk = Double(buf[base]), yk = Double(buf[base + 1]), pk = buf[base + 2]
                  if k == n - 1 {
                    if !coalesceSafe { _ = act.postPointer(.leftMouseDragged, localX: xk, localY: yk, pressure: pk, eventNum: evId, frame: f); cursors[ci].events += 1 }
                    _ = act.postPointer(.leftMouseUp, localX: xk, localY: yk, pressure: pk, eventNum: evId, frame: f); cursors[ci].events += 1
                  } else {
                    _ = act.postPointer(.leftMouseDragged, localX: xk, localY: yk, pressure: pk, eventNum: evId, frame: f); cursors[ci].events += 1
                  }
                }
              }
              idx += n * 3; cursors[ci].strokes += 1; ran += 1
            } else if op == 3 {
              idx += 1
            } else if op == 4 {
              idx += 2
            } else {
              idx = floatCount; break
            }
          }
          cursors[ci].idx = idx
          if idx >= floatCount {
            cursors[ci].done = true
            activeCount -= 1
          }
        }
      }
      let elapsedMs = Double(nowNanos() &- tStart) / 1e6
      let summary = cursors.map { ["pid": Int($0.actor.pid), "wid": $0.actor.wid, "strokes": $0.strokes, "events": $0.events] }
      reply(["ok": true, "windows": cursors.count, "exec_ms": elapsedMs, "jobs": summary], t0: t0)
    }

  case "stream_start":
    let fps = (req["fps"] as? NSNumber)?.intValue ?? 120
    let scale = (req["scale"] as? NSNumber)?.doubleValue ?? 1.0
    Task {
      let hub = WindowStreamHub(wid: CGWindowID(wid))
      let res = await hub.start(fps: fps, scale: scale)
      if res["ok"] as? Bool == true { streamReg.set(CGWindowID(wid), hub) }
      reply(res, t0: t0)
    }

  case "stream_stop":
    Task {
      if let hub = streamReg.remove(CGWindowID(wid)) { await hub.stop() }
      reply(["ok": true, "wid": wid], t0: t0)
    }

  case "stream_stop_all":
    Task {
      let all = streamReg.removeAll()
      for hub in all { await hub.stop() }
      reply(["ok": true, "stopped": all.count], t0: t0)
    }

  case "gpu_ssim":
    // Zero-copy comparison between live SCStream window CVPixelBuffer and reference image path on Metal GPU!
    let refPath = req["ref_path"] as? String ?? ""
    let offX = (req["off_x"] as? NSNumber)?.intValue ?? 0
    let offY = (req["off_y"] as? NSNumber)?.intValue ?? 0
    let tileSize = (req["tile_size"] as? NSNumber)?.intValue ?? 16
    DispatchQueue.global(qos: .userInteractive).async {
      guard let eng = metalEngine, let hub = streamReg.get(CGWindowID(wid)) else {
        reply(["ok": false, "error": "stream not started or metal unavailable"], t0: t0); return
      }
      let (pb, _, fc) = hub.snapshotBuffer()
      guard let buf = pb, let curTex = eng.zeroCopyTexture(from: buf) else {
        reply(["ok": false, "error": "no frame yet (frames=\(fc))"], t0: t0); return
      }
      guard let refTex = eng.loadPNGorJPGTexture(path: refPath) else {
        reply(["ok": false, "error": "cannot load ref_path"], t0: t0); return
      }
      var res = eng.computeResidualSSIM(curTex: curTex, refTex: refTex, offX: offX, offY: offY, tileSize: tileSize)
      res["frames_seen"] = fc
      reply(res, t0: t0)
    }

  case "stream_save_png":
    // Save latest zero-copy SCStream frame directly to PNG (for timelapse / verification)
    let outPath = req["path"] as? String ?? ""
    DispatchQueue.global(qos: .userInteractive).async {
      guard let hub = streamReg.get(CGWindowID(wid)) else {
        reply(["ok": false, "error": "stream not started"], t0: t0); return
      }
      let (pb, _, fc) = hub.snapshotBuffer()
      guard let buf = pb else { reply(["ok": false, "error": "no frame yet (frames=\(fc))"], t0: t0); return }
      let ci = CIImage(cvPixelBuffer: buf)
      let ctx = CIContext(options: [.useSoftwareRenderer: false])
      guard let cg = ctx.createCGImage(ci, from: ci.extent),
            let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: outPath) as CFURL, "public.png" as CFString, 1, nil) else {
        reply(["ok": false, "error": "png encode failed"], t0: t0); return
      }
      CGImageDestinationAddImage(dest, cg, nil)
      let ok = CGImageDestinationFinalize(dest)
      reply(["ok": ok, "path": outPath, "w": cg.width, "h": cg.height, "frames_seen": fc], t0: t0)
    }

  case "window_capture":
    // One-shot background ScreenCaptureKit single-frame window capture (0 focus steal, works behind other windows!)
    let outPath = req["path"] as? String ?? ""
    let scale = max(0.5, min(3.0, (req["scale"] as? NSNumber)?.doubleValue ?? 2.0))
    let maxDim = (req["max_dim"] as? NSNumber)?.intValue ?? 0
    let quality = max(0.2, min(1.0, (req["quality"] as? NSNumber)?.doubleValue ?? 0.72))
    DispatchQueue.global(qos: .userInteractive).async {
      guard wid > 0, !outPath.isEmpty else {
        reply(["ok": false, "error": "window_id and path required"], t0: t0); return
      }
      guard let snap = captureWindowCGImage(wid: CGWindowID(wid), scale: scale) else {
        reply(["ok": false, "error": "window \(wid) capture failed"], t0: t0); return
      }
      let outImg = scaleCGImageIfNeeded(snap.image, maxDim: maxDim)
      let ok = writeCGImage(outImg, toPath: outPath, quality: quality)
      let f = snap.frame
      reply([
        "ok": ok, "wid": wid, "path": outPath,
        "w": outImg.width, "h": outImg.height,
        "frame": [Int(f.minX.rounded()), Int(f.minY.rounded()), Int(f.width.rounded()), Int(f.height.rounded())]
      ], t0: t0)
    }

  case "window_ocr":
    // Local Apple Silicon Vision OCR + optional ROI crop + Y-cluster block grouping + salient unlabeled icon detection (0 focus steal!)
    let scale = max(1.0, min(3.0, (req["scale"] as? NSNumber)?.doubleValue ?? 2.0))
    let accurate = (req["accurate"] as? Bool) ?? true
    let roiRect = parseNormalizedRoi(req["roi"])
    let groupBlocks = (req["group_blocks"] as? Bool) ?? false
    let includeIcons = (req["include_icons"] as? Bool) ?? (roiRect == nil && !groupBlocks)
    let langs = (req["languages"] as? [String]) ?? ["vi-VN", "en-US"]
    let minConf = Float((req["min_confidence"] as? NSNumber)?.doubleValue ?? 0.25)
    let query = (req["query"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let savePath = (req["save_path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let maxDim = (req["max_dim"] as? NSNumber)?.intValue ?? 1280
    let quality = max(0.2, min(1.0, (req["quality"] as? NSNumber)?.doubleValue ?? 0.72))
    visionQueue.async {
      guard wid > 0 else { reply(["ok": false, "error": "window_id required"], t0: t0); return }
      let tCap0 = nowNanos()
      guard let snap = captureWindowCGImage(wid: CGWindowID(wid), scale: scale) else {
        reply(["ok": false, "error": "window \(wid) capture failed"], t0: t0); return
      }
      let captureMs = Double(nowNanos() &- tCap0) / 1e6
      let tOcr0 = nowNanos()
      let ocrRes = runWindowVisionOCR(cgImage: snap.image, winFrame: snap.frame, languages: langs, accurate: accurate, minConf: minConf, query: query, roi: roiRect)
      let items = ocrRes.items
      var blocks: [[String: Any]] = []
      if groupBlocks {
        blocks = groupOcrBlocks(items, winFrame: snap.frame)
      }
      var icons: [[String: Any]] = []
      if includeIcons {
        let wLog = max(1.0, Double(snap.frame.width)), hLog = max(1.0, Double(snap.frame.height))
        let textRects: [CGRect] = items.compactMap { it in
          guard let lf = it["local_frame"] as? [String: Int],
                let x = lf["x"], let y = lf["y"], let w = lf["w"], let h = lf["h"] else { return nil }
          return CGRect(x: Double(x) / wLog, y: Double(y) / hLog, width: Double(w) / wLog, height: Double(h) / hLog)
        }
        icons = detectVisualIcons(cgImage: snap.image, winFrame: snap.frame, existingTextBoxes: textRects, startIndex: items.count)
      }
      let ocrMs = Double(nowNanos() &- tOcr0) / 1e6
      var savedOk = false
      var savedSize: [Int] = []
      if !savePath.isEmpty {
        let outImg = scaleCGImageIfNeeded(snap.image, maxDim: maxDim)
        savedOk = writeCGImage(outImg, toPath: savePath, quality: quality)
        if savedOk { savedSize = [outImg.width, outImg.height] }
      }
      let f = snap.frame
      let texts = items.compactMap { $0["text"] as? String }
      var res: [String: Any] = [
        "ok": true, "wid": wid,
        "frame": ["x": Int(f.minX.rounded()), "y": Int(f.minY.rounded()), "w": Int(f.width.rounded()), "h": Int(f.height.rounded())],
        "image_size": [snap.image.width, snap.image.height],
        "ocr_image_size": ocrRes.ocrImageSize,
        "items": items, "icons": icons, "texts": texts, "count": items.count, "icon_count": icons.count,
        "capture_ms": (captureMs * 100).rounded() / 100,
        "ocr_ms": (ocrMs * 100).rounded() / 100
      ]
      if let r = roiRect {
        res["roi"] = [Double(r.minX), Double(r.minY), Double(r.width), Double(r.height)]
      }
      if groupBlocks {
        res["blocks"] = blocks
        res["block_count"] = blocks.count
      }
      if !savePath.isEmpty {
        res["saved"] = savedOk
        res["saved_path"] = savePath
        if !savedSize.isEmpty { res["saved_size"] = savedSize }
      }
      reply(res, t0: t0)
    }

  case "file_ocr":
    // Run local Apple Silicon Vision OCR + ROI + Y-cluster block grouping on any local PNG/JPG (powers Android ADB OCR fallback & benchmarks!)
    let imgPath = (req["path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let accurate = (req["accurate"] as? Bool) ?? true
    let roiRect = parseNormalizedRoi(req["roi"])
    let groupBlocks = (req["group_blocks"] as? Bool) ?? false
    let langs = (req["languages"] as? [String]) ?? ["vi-VN", "en-US"]
    let minConf = Float((req["min_confidence"] as? NSNumber)?.doubleValue ?? 0.25)
    let query = (req["query"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    visionQueue.async {
      guard !imgPath.isEmpty,
            let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: imgPath) as CFURL, nil),
            let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        reply(["ok": false, "error": "cannot load image at path: \(imgPath)"], t0: t0); return
      }
      let frame = CGRect(x: 0, y: 0, width: cg.width, height: cg.height)
      let tOcr0 = nowNanos()
      let ocrRes = runWindowVisionOCR(cgImage: cg, winFrame: frame, languages: langs, accurate: accurate, minConf: minConf, query: query, roi: roiRect)
      let items = ocrRes.items
      let blocks = groupBlocks ? groupOcrBlocks(items, winFrame: frame) : []
      let ocrMs = Double(nowNanos() &- tOcr0) / 1e6
      let texts = items.compactMap { $0["text"] as? String }
      var res: [String: Any] = [
        "ok": true, "path": imgPath,
        "image_size": [cg.width, cg.height],
        "ocr_image_size": ocrRes.ocrImageSize,
        "items": items, "texts": texts, "count": items.count,
        "ocr_ms": (ocrMs * 100).rounded() / 100
      ]
      if let r = roiRect { res["roi"] = [Double(r.minX), Double(r.minY), Double(r.width), Double(r.height)] }
      if groupBlocks { res["blocks"] = blocks; res["block_count"] = blocks.count }
      reply(res, t0: t0)
    }

  case "image_decode_rgb":
    // Decode any PNG/JPG/HEIC/WebP image cleanly into center-cropped RGB bytes via CoreGraphics (~4ms, zero external deps!)
    let imgPath = (req["path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let outW = max(8, min(1600, (req["width"] as? NSNumber)?.intValue ?? 400))
    let outH = max(8, min(1600, (req["height"] as? NSNumber)?.intValue ?? 400))
    let outRawPath = (req["out_raw_path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    DispatchQueue.global(qos: .userInitiated).async {
      guard !imgPath.isEmpty,
            let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: imgPath) as CFURL, nil),
            let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        reply(["ok": false, "error": "cannot load image at path: \(imgPath)"], t0: t0); return
      }
      let sw = Double(cg.width), sh = Double(cg.height)
      let targetAR = Double(outW) / Double(outH)
      let srcAR = sw / max(1.0, sh)
      let cropRect: CGRect
      if srcAR > targetAR {
        let nw = (sh * targetAR).rounded()
        cropRect = CGRect(x: ((sw - nw) * 0.5).rounded(), y: 0, width: nw, height: sh)
      } else {
        let nh = (sw / targetAR).rounded()
        cropRect = CGRect(x: 0, y: ((sh - nh) * 0.5).rounded(), width: sw, height: nh)
      }
      let cropped = cg.cropping(to: cropRect) ?? cg
      var rgba = [UInt8](repeating: 0, count: outW * outH * 4)
      guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
            let ctx = CGContext(data: &rgba, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: outW * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        reply(["ok": false, "error": "CGContext alloc failed"], t0: t0); return
      }
      ctx.interpolationQuality = .high
      ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: outW, height: outH))
      var rgb = Data(count: outW * outH * 3)
      rgb.withUnsafeMutableBytes { dstRaw in
        let dst = dstRaw.bindMemory(to: UInt8.self)
        var j = 0
        for i in stride(from: 0, to: rgba.count, by: 4) {
          dst[j] = rgba[i]; dst[j + 1] = rgba[i + 1]; dst[j + 2] = rgba[i + 2]
          j += 3
        }
      }
      if !outRawPath.isEmpty {
        do {
          try rgb.write(to: URL(fileURLWithPath: outRawPath))
          reply(["ok": true, "width": outW, "height": outH, "src_w": cg.width, "src_h": cg.height, "bytes": rgb.count, "out_raw_path": outRawPath], t0: t0)
        } catch {
          reply(["ok": false, "error": "write failed: \(error.localizedDescription)"], t0: t0)
        }
      } else {
        reply(["ok": true, "width": outW, "height": outH, "src_w": cg.width, "src_h": cg.height, "bytes": rgb.count, "rgb_b64": rgb.base64EncodedString()], t0: t0)
      }
    }

  case "window_sample_rgb":
    // Sample exact rendered RGB colors at window-local logical points (powers zero-hardcode swatch palette auto-discovery!)
    let ptsRaw = req["points"] as? [[NSNumber]] ?? []
    DispatchQueue.global(qos: .userInitiated).async {
      guard wid > 0, !ptsRaw.isEmpty else {
        reply(["ok": false, "error": "window_id and non-empty points [[x,y],...] required"], t0: t0); return
      }
      guard let snap = captureWindowCGImage(wid: CGWindowID(wid), scale: 1.0) else {
        reply(["ok": false, "error": "window \(wid) capture failed"], t0: t0); return
      }
      let img = snap.image
      let iw = img.width, ih = img.height
      let scaleX = Double(iw) / max(1.0, Double(snap.frame.width))
      let scaleY = Double(ih) / max(1.0, Double(snap.frame.height))
      var rgba = [UInt8](repeating: 0, count: iw * ih * 4)
      guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
            let ctx = CGContext(data: &rgba, width: iw, height: ih, bitsPerComponent: 8, bytesPerRow: iw * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        reply(["ok": false, "error": "CGContext alloc failed"], t0: t0); return
      }
      ctx.draw(img, in: CGRect(x: 0, y: 0, width: iw, height: ih))
      var samples: [[Int]] = []
      for p in ptsRaw {
        if p.count < 2 { samples.append([0, 0, 0]); continue }
        let px = max(0, min(iw - 1, Int((p[0].doubleValue * scaleX).rounded())))
        let py = max(0, min(ih - 1, Int((p[1].doubleValue * scaleY).rounded())))
        // 3x3 average for anti-aliasing robustness
        var sr = 0, sg = 0, sb = 0, cnt = 0
        for dy in -1...1 {
          let yy = max(0, min(ih - 1, py + dy))
          for dx in -1...1 {
            let xx = max(0, min(iw - 1, px + dx))
            let off = (yy * iw + xx) * 4
            sr += Int(rgba[off]); sg += Int(rgba[off + 1]); sb += Int(rgba[off + 2]); cnt += 1
          }
        }
        samples.append([sr / max(1, cnt), sg / max(1, cnt), sb / max(1, cnt)])
      }
      reply(["ok": true, "wid": wid, "count": samples.count, "samples": samples], t0: t0)
    }

  case "reflex_start":
    guard let hub = streamReg.get(CGWindowID(wid)) else {
      reply(["ok": false, "error": "call stream_start before reflex_start"], t0: t0); return
    }
    let ctrl = ReflexController(pid: pid, wid: wid, hub: hub, cfg: req)
    reflexReg.set(CGWindowID(wid), ctrl)
    ctrl.attach()
    reply(["ok": true, "pid": Int(pid), "wid": wid, "mode": ctrl.mode], t0: t0)

  case "reflex_stop":
    guard let ctrl = reflexReg.remove(CGWindowID(wid)) else {
      reply(["ok": false, "error": "no active reflex on wid \(wid)"], t0: t0); return
    }
    let stats = ctrl.detach()
    reply(stats, t0: t0)

  case "ax_watch":
    DispatchQueue.global(qos: .userInitiated).async {
      reply(axReg.watch(pid: pid), t0: t0)
    }

  case "ax_delta":
    let sinceGen = (req["since_gen"] as? NSNumber)?.intValue ?? 0
    DispatchQueue.global(qos: .userInteractive).async {
      reply(axReg.read(pid: pid, sinceGen: sinceGen), t0: t0)
    }

  case "rec_start":
    let recId = req["rec_id"] as? String ?? "r\(wid)"
    let path = req["path"] as? String ?? "/tmp/river-rec.mp4"
    let fps = (req["fps"] as? NSNumber)?.intValue ?? 60
    let scale = (req["scale"] as? NSNumber)?.doubleValue ?? 1.0
    let displayId = (req["display_id"] as? NSNumber)?.uint32Value ?? 0
    let maxW = (req["max_width"] as? NSNumber)?.intValue ?? 2560
    var crop: CGRect? = nil
    if let r = req["crop"] as? [NSNumber], r.count == 4 {
      crop = CGRect(x: r[0].doubleValue, y: r[1].doubleValue, width: r[2].doubleValue, height: r[3].doubleValue)
    }
    Task {
      let rec = VideoRecorder(idKey: recId, path: path, fps: fps)
      let res = displayId > 0
        ? await rec.startDisplay(displayID: CGDirectDisplayID(displayId), maxWidth: maxW, cropRect: crop)
        : await rec.startWindow(wid: CGWindowID(wid), scale: scale)
      if res["ok"] as? Bool == true { recReg.set(recId, rec) }
      reply(res, t0: t0)
    }

  case "rec_stop":
    let recId = req["rec_id"] as? String ?? "r\(wid)"
    Task {
      guard let rec = recReg.remove(recId) else {
        reply(["ok": false, "error": "no recorder \(recId)"], t0: t0); return
      }
      let res = await rec.stop()
      reply(res, t0: t0)
    }

  case "quit":
    reply(["ok": true], t0: t0)
    exit(0)

  default:
    reply(["ok": false, "error": "unknown cmd: \(cmd)"], t0: t0)
  }
}

// MARK: - Main Entrypoint (Main RunLoop for AXObserver + NSWorkspace; dedicated reader thread for non-blocking stdin!)
_ = NSApplication.shared
setvbuf(stdout, nil, _IONBF, 0)

Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    if line.isEmpty { continue }
    guard let data = line.data(using: .utf8),
          let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      emit(["ok": false, "error": "bad json"])
      continue
    }
    dispatchCommand(req)
  }
  exit(0)
}

emit(["ev": "ready", "engine": "river-core-v2", "gpu": metalEngine?.device.name ?? "none", "skylight": skyPost != nil])
prewarmVisionOCR()
RunLoop.main.run()
