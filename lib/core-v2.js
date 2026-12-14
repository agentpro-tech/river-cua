// RIVER CUA v2 — Persistent bridge to native/build/river-core-v2.
// Provides SkyLight per-window actor pool (0 focus steal, 0 cursor hijack, zero usleep),
// binary Float32 stroke_batch & multi-window stroke_interleave, Live AX Shadow Tree (< 2ms),
// Zero-Copy SCStream->Metal visual verify (< 0.5ms) with automatic idle stream release,
// System 0 Reflex Engine (< 0.4ms), and 60fps VideoToolbox recording.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { coreV2Bin } from "./context.js";

const BIN = () => coreV2Bin();
const IDLE_STREAM_MS = 2_500;
const SILENT_MS = 12_000;

let proc = null;
let buf = "";
let nextId = 1;
let readyInfo = null;
let readyWaiters = [];
let starting = false;
const pending = new Map();       // id -> { resolve, timer, cmd, startedAt }
const activeStreams = new Map(); // wid -> { timer, pinned: Set<string>, startedAt }
const watchedPids = new Set();

function resolveAllPending(errMsg) {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, error: errMsg });
  }
  pending.clear();
  for (const [, s] of activeStreams) if (s.timer) clearTimeout(s.timer);
  activeStreams.clear();
  watchedPids.clear();
}

function flushReady(info) {
  const list = readyWaiters;
  readyWaiters = [];
  for (const fn of list) fn(info);
}

function ensureProc() {
  if (proc && !proc.killed && proc.exitCode === null) return proc;
  const bin = BIN();
  if (!existsSync(bin)) return null;
  readyInfo = null;
  starting = true;
  const child = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
  proc = child;
  buf = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.ev === "ready") {
        readyInfo = {
          engine: msg.engine || "river-core-v2",
          gpu: msg.gpu || "unknown",
          skylight: !!msg.skylight,
          pid: child.pid,
          startedAt: Date.now(),
        };
        starting = false;
        flushReady(readyInfo);
        continue;
      }
      if (msg.id !== undefined && msg.id !== null) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      }
    }
  });

  child.stderr.on("data", () => {});
  child.on("error", (err) => {
    if (proc === child) proc = null;
    starting = false;
    readyInfo = null;
    flushReady(null);
    resolveAllPending(`river-core-v2 spawn error: ${err.message}`);
  });
  child.on("exit", (code, sig) => {
    if (proc === child) proc = null;
    starting = false;
    readyInfo = null;
    flushReady(null);
    resolveAllPending(`river-core-v2 exited (${sig || code})`);
  });
  return child;
}

function waitReady(timeoutMs = 3_000) {
  if (readyInfo && proc && !proc.killed && proc.exitCode === null) return Promise.resolve(readyInfo);
  if (!ensureProc()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(t); resolve(v); };
    const t = setTimeout(() => done(readyInfo), timeoutMs);
    if (typeof t.unref === "function") t.unref();
    readyWaiters.push(done);
  });
}

export async function coreV2Call(cmd, args = {}, timeoutMs = 10_000) {
  const info = await waitReady(3_000);
  if (!info || !proc || proc.killed || proc.exitCode !== null) {
    return { ok: false, error: existsSync(BIN()) ? "river-core-v2 failed to start" : "river-core-v2 binary not built" };
  }
  const id = nextId++;
  const payload = JSON.stringify({ id, cmd, ...args }) + "\n";
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      // If a single command stalls past SILENT_MS + timeout, recycle daemon cleanly
      if (Date.now() - p.startedAt > Math.max(timeoutMs, SILENT_MS)) {
        try { proc?.kill("SIGKILL"); } catch {}
      }
      resolve({ ok: false, error: `river-core-v2 timeout (${cmd}, ${timeoutMs}ms)` });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    pending.set(id, { resolve, timer, cmd, startedAt: Date.now() });
    try {
      proc.stdin.write(payload);
    } catch (e) {
      pending.delete(id);
      clearTimeout(timer);
      resolve({ ok: false, error: `river-core-v2 write failed: ${e.message}` });
    }
  });
}

let readyCache = { ok: false, at: 0, info: null };
export async function coreV2Ready(force = false) {
  if (!force && Date.now() - readyCache.at < 30_000) return readyCache.ok;
  if (!existsSync(BIN())) {
    readyCache = { ok: false, at: Date.now(), info: null };
    return false;
  }
  const r = await coreV2Call("ping", {}, 3_000);
  const ok = !!(r?.ok && r.skylight);
  readyCache = { ok, at: Date.now(), info: r?.ok ? r : null };
  return ok;
}

export async function coreV2Status() {
  const bin = BIN();
  const built = existsSync(bin);
  if (!built) return { ok: false, built: false, bin, engine: "river-core-v2", error: "binary not built" };
  const r = await coreV2Call("ping", {}, 3_000);
  return {
    ok: !!r?.ok,
    built: true,
    bin,
    engine: r?.engine || "river-core-v2",
    version: "2.0.0",
    gpu: r?.gpu || readyInfo?.gpu || "unknown",
    skylight: !!r?.skylight,
    actors: r?.actors ?? 0,
    active_streams: r?.active_streams ?? 0,
    active_reflexes: r?.active_reflexes ?? 0,
    active_recorders: r?.active_recorders ?? 0,
    ping_ms: r?.ms !== undefined ? Number(r.ms.toFixed(3)) : null,
    daemon_pid: proc?.pid || null,
    capabilities: [
      "skylight_actor_pool",
      "zero_usleep_mach_wait",
      "binary_stroke_batch",
      "multi_window_stroke_interleave",
      "live_ax_shadow_delta",
      "zero_copy_scstream_roi_verify",
      "metal_gpu_ssim",
      "closed_loop_auto_pace",
      "system0_reflex_engine",
      "videotoolbox_60fps_recorder",
      "tier_c_wayland_uinput_docker",
    ],
  };
}

export function mountCoreV2(app) {
  app.get("/cua/v2/status", async (_req, res) => {
    try { res.json(await coreV2Status()); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });
}

// ── Automatic SCStream idle release (prevents macOS purple screen-capture pill from staying on!) ──
function scheduleStreamRelease(wid, ttlMs = IDLE_STREAM_MS) {
  const entry = activeStreams.get(wid);
  if (!entry) return;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.pinned.size > 0) return; // reflex or explicit caller holds stream
  entry.timer = setTimeout(async () => {
    const cur = activeStreams.get(wid);
    if (!cur || cur.pinned.size > 0) return;
    activeStreams.delete(wid);
    await coreV2Call("stream_stop", { window_id: wid }, 3_000).catch(() => {});
  }, ttlMs);
  if (typeof entry.timer.unref === "function") entry.timer.unref();
}

export async function ensureWindowStream(wid, { fps = 60, scale = 1.0, pin = null, ttlMs = IDLE_STREAM_MS } = {}) {
  const id = Number(wid);
  if (!id) return { ok: false, error: "window_id required for SCStream" };
  let entry = activeStreams.get(id);
  if (entry) {
    if (pin) entry.pinned.add(pin);
    scheduleStreamRelease(id, ttlMs);
    return { ok: true, wid: id, reused: true };
  }
  const r = await coreV2Call("stream_start", { window_id: id, fps, scale }, 5_000);
  if (!r?.ok) return r;
  entry = { timer: null, pinned: new Set(pin ? [pin] : []), startedAt: Date.now() };
  activeStreams.set(id, entry);
  // Wait briefly for first zero-copy CVPixelBuffer frame to arrive
  await new Promise((ok) => setTimeout(ok, 140));
  scheduleStreamRelease(id, ttlMs);
  return { ...r, reused: false };
}

export async function releaseWindowStream(wid, { unpin = null, immediate = false } = {}) {
  const id = Number(wid);
  const entry = activeStreams.get(id);
  if (!entry) return { ok: true, wid: id };
  if (unpin) entry.pinned.delete(unpin);
  if (immediate && entry.pinned.size === 0) {
    if (entry.timer) clearTimeout(entry.timer);
    activeStreams.delete(id);
    return coreV2Call("stream_stop", { window_id: id }, 3_000);
  }
  scheduleStreamRelease(id);
  return { ok: true, wid: id, pinned: entry.pinned.size };
}

// ── macOS Virtual Keycode Map (US ANSI layout) ─────────────────────────────────
const KEY_CODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15,
  y: 16, t: 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
  "-": 27, "8": 28, "0": 29, "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, return: 36, enter: 36,
  l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43, "/": 44, n: 45, m: 46, ".": 47,
  tab: 48, space: 49, "`": 50, backspace: 51, delete: 51, escape: 53, esc: 53,
  f17: 64, f18: 79, f19: 80, f20: 90, f5: 96, f6: 97, f7: 98, f3: 99, f8: 100, f9: 101,
  f11: 103, f13: 105, f16: 106, f14: 107, f10: 109, f12: 111, f15: 113,
  help: 114, home: 115, pageup: 116, forwarddelete: 117, f4: 118, end: 119, f2: 120,
  pagedown: 121, f1: 122, left: 123, right: 124, down: 125, up: 126,
};

const MOD_ALIAS = {
  cmd: "cmd", command: "cmd", meta: "cmd", super: "cmd",
  shift: "shift",
  alt: "alt", option: "alt", opt: "alt",
  ctrl: "ctrl", control: "ctrl",
};

export function parseKeyCombo(keys) {
  const raw = (Array.isArray(keys) ? keys : String(keys || "").split("+"))
    .map((k) => String(k).trim().toLowerCase())
    .filter(Boolean);
  const mods = [];
  let mainKey = null;
  for (const k of raw) {
    if (MOD_ALIAS[k]) {
      if (!mods.includes(MOD_ALIAS[k])) mods.push(MOD_ALIAS[k]);
    } else {
      mainKey = k;
    }
  }
  if (!mainKey) return null;
  const keyCode = KEY_CODES[mainKey];
  if (keyCode === undefined) return null;
  return { keyCode, mods, mainKey };
}

// ── Binary Float32 Stroke Batch Encoder ────────────────────────────────────────
// Opcode 1 = CLICK (x, y, pressure)
// Opcode 2 = STROKE (n, [x, y, pressure] * n)
// Opcode 3 = WAIT_US (us)
// Opcode 4 = MOVE (x, y)
export function encodeStrokeBatch(ops = []) {
  const floats = [];
  for (const op of ops) {
    if (!op) continue;
    if (Array.isArray(op)) {
      // Shorthand polyline: [[x,y], [x,y], ...]
      if (op.length === 0) continue;
      floats.push(2.0, op.length);
      for (const pt of op) floats.push(Number(pt[0]) || 0, Number(pt[1]) || 0, pt[2] !== undefined ? Number(pt[2]) : 1.0);
      continue;
    }
    const kind = String(op.type || op.op || (Array.isArray(op.points) ? "stroke" : "click")).toLowerCase();
    if (kind === "click") {
      floats.push(1.0, Number(op.x) || 0, Number(op.y) || 0, op.pressure !== undefined ? Number(op.pressure) : 1.0);
    } else if (kind === "stroke" && Array.isArray(op.points) && op.points.length) {
      floats.push(2.0, op.points.length);
      for (const pt of op.points) {
        if (Array.isArray(pt)) floats.push(Number(pt[0]) || 0, Number(pt[1]) || 0, pt[2] !== undefined ? Number(pt[2]) : 1.0);
        else floats.push(Number(pt.x) || 0, Number(pt.y) || 0, pt.pressure !== undefined ? Number(pt.pressure) : 1.0);
      }
    } else if (kind === "wait" || kind === "wait_us") {
      floats.push(3.0, Math.max(0, Number(op.us ?? op.wait_us ?? (op.ms ? op.ms * 1000 : 0)) || 0));
    } else if (kind === "move") {
      floats.push(4.0, Number(op.x) || 0, Number(op.y) || 0);
    }
  }
  const f32 = new Float32Array(floats);
  return Buffer.from(f32.buffer).toString("base64");
}

// ── High-level v2 primitives ───────────────────────────────────────────────────
export async function v2Click({ pid, wid, x, y, screenX, screenY, button = "left", double = false, clicks, mods = [], holdMs = 0, paceUs = 8_000 } = {}) {
  const args = {
    pid: Number(pid),
    window_id: Number(wid),
    button: button === "right" ? "right" : "left",
    clicks: clicks ? Number(clicks) : (double ? 2 : 1),
    pace_us: Number(paceUs) || 8_000,
    hold_ms: Math.max(0, Math.min(5_000, Number(holdMs) || 0)),
    mods: Array.isArray(mods) ? mods : [],
    refresh: true,
  };
  if (screenX !== undefined && screenY !== undefined) {
    args.screen_x = Number(screenX);
    args.screen_y = Number(screenY);
  } else {
    args.x = Number(x);
    args.y = Number(y);
  }
  return coreV2Call("bg_click", args, Math.max(6_000, (Number(holdMs) || 0) + 4_000));
}

export async function v2Drag({ pid, wid, x1, y1, x2, y2, durationMs = 240, steps, coalesceSafe = false } = {}) {
  const dist = Math.hypot(x2 - x1, y2 - y1);
  const n = Math.max(3, Math.min(80, Number(steps) || Math.max(6, Math.round(dist / 12))));
  const pts = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    pts.push([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, 1.0]);
  }
  const paceUs = Math.max(200, Math.round((Math.max(40, Number(durationMs) || 240) * 1000) / n));
  const binB64 = encodeStrokeBatch([{ type: "stroke", points: pts }]);
  return coreV2Call("stroke_batch", {
    pid: Number(pid),
    window_id: Number(wid),
    bin_b64: binB64,
    pace_us: paceUs,
    stroke_gap_us: 1_500,
    coalesce_safe: !!coalesceSafe,
  }, Math.max(8_000, (Number(durationMs) || 240) + 5_000));
}

export async function v2Key({ pid, wid, keys, times = 1, holdUs = 8_000 } = {}) {
  const parsed = parseKeyCombo(keys);
  if (!parsed) return { ok: false, error: `unsupported key combo for v2 SkyLight: ${JSON.stringify(keys)}` };
  const n = Math.max(1, Math.min(20, Number(times) || 1));
  let last = null;
  for (let i = 0; i < n; i++) {
    last = await coreV2Call("bg_key", {
      pid: Number(pid),
      window_id: Number(wid),
      key_code: parsed.keyCode,
      mods: parsed.mods,
      hold_us: Number(holdUs) || 8_000,
    }, 5_000);
    if (!last?.ok) return last;
  }
  return { ...last, key: parsed.mainKey, mods: parsed.mods, times: n };
}

export async function v2Type({ pid, wid, text, paceUs = 0 } = {}) {
  return coreV2Call("bg_text", {
    pid: Number(pid),
    window_id: Number(wid),
    text: String(text ?? ""),
    pace_us: Number(paceUs) || 0,
  }, Math.max(8_000, String(text ?? "").length * 10 + 4_000));
}

export async function v2StrokeBatch({ pid, wid, strokes, binB64, binPath, paceUs = 0, strokeGapUs = 0, coalesceSafe = true } = {}) {
  const args = {
    pid: Number(pid),
    window_id: Number(wid),
    pace_us: Number(paceUs) || 0,
    stroke_gap_us: Number(strokeGapUs) || 0,
    coalesce_safe: coalesceSafe !== false,
  };
  if (binPath) args.bin_path = String(binPath);
  else if (binB64) args.bin_b64 = String(binB64);
  else if (Array.isArray(strokes)) args.bin_b64 = encodeStrokeBatch(strokes);
  else return { ok: false, error: "strokes array, bin_b64, or bin_path required" };
  return coreV2Call("stroke_batch", args, 120_000);
}

export async function v2StrokeInterleave({ jobs = [], chunkStrokes = 16, coalesceSafe = true } = {}) {
  return coreV2Call("stroke_interleave", {
    jobs,
    chunk_strokes: Math.max(1, Number(chunkStrokes) || 16),
    coalesce_safe: coalesceSafe !== false,
  }, 180_000);
}

export async function v2AxWatch({ pid } = {}) {
  const p = Number(pid);
  const r = await coreV2Call("ax_watch", { pid: p }, 6_000);
  if (r?.ok) watchedPids.add(p);
  return r;
}

export async function v2AxDelta({ pid, sinceGen = 0 } = {}) {
  const p = Number(pid);
  if (!watchedPids.has(p)) {
    const w = await v2AxWatch({ pid: p });
    if (!w?.ok) return w;
  }
  return coreV2Call("ax_delta", { pid: p, since_gen: Number(sinceGen) || 0 }, 3_000);
}

export async function v2VerifyRoi({ wid, roi, saveBaseline = false, threshold = 15, minPixels = 5, scale = 1.0, keepStream = false } = {}) {
  const id = Number(wid);
  const st = await ensureWindowStream(id, { fps: 60, scale, pin: keepStream ? "roi" : null });
  if (!st?.ok) return st;
  if (keepStream) {
    // Safety ceiling: if caller saves a baseline and never calls compare, auto-unpin after 30s
    const safety = setTimeout(() => { releaseWindowStream(id, { unpin: "roi" }).catch(() => {}); }, 30_000);
    if (typeof safety.unref === "function") safety.unref();
  }
  const r = await coreV2Call("roi_diff_verify", {
    window_id: id,
    roi: Array.isArray(roi) ? roi.map(Number) : [],
    save_baseline: !!saveBaseline,
    threshold: Number(threshold) || 15,
    min_pixels: Number(minPixels) || 5,
  }, 4_000);
  if (!keepStream) await releaseWindowStream(id, { unpin: "roi" });
  return r;
}

export async function v2GpuSsim({ wid, refPath, offX = 0, offY = 0, tileSize = 16, scale = 1.0 } = {}) {
  const id = Number(wid);
  const st = await ensureWindowStream(id, { fps: 60, scale });
  if (!st?.ok) return st;
  const r = await coreV2Call("gpu_ssim", {
    window_id: id,
    ref_path: String(refPath || ""),
    off_x: Number(offX) || 0,
    off_y: Number(offY) || 0,
    tile_size: Number(tileSize) || 16,
  }, 6_000);
  scheduleStreamRelease(id);
  return r;
}

export async function v2AutoPace({ pid, wid, x = 200, y = 200, w = 120, scale = 1.0 } = {}) {
  const id = Number(wid);
  const st = await ensureWindowStream(id, { fps: 60, scale, pin: "auto_pace" });
  if (!st?.ok) return st;
  try {
    return await coreV2Call("auto_pace_probe", {
      pid: Number(pid),
      window_id: id,
      x: Number(x) || 200,
      y: Number(y) || 200,
      w: Number(w) || 120,
      scale: Number(scale) || 1.0,
    }, 20_000);
  } finally {
    await releaseWindowStream(id, { unpin: "auto_pace", immediate: true }).catch(() => {});
  }
}

export async function v2ReflexStart({ pid, wid, fps = 120, scale = 1.0, ...rest } = {}) {
  const id = Number(wid);
  const st = await ensureWindowStream(id, { fps, scale, pin: "reflex" });
  if (!st?.ok) return st;
  return coreV2Call("reflex_start", { pid: Number(pid), window_id: id, ...rest }, 6_000);
}

export async function v2ReflexStop({ wid } = {}) {
  const id = Number(wid);
  const r = await coreV2Call("reflex_stop", { window_id: id }, 5_000);
  await releaseWindowStream(id, { unpin: "reflex", immediate: true }).catch(() => {});
  return r;
}

export async function v2RecStart({ wid, recId, path, fps = 60, scale = 1.0, displayId = 0, maxWidth = 2560, crop } = {}) {
  const args = {
    window_id: Number(wid) || 0,
    rec_id: recId || `r${wid || displayId || "main"}`,
    path: path || `/tmp/river-cua-rec-${Date.now()}.mp4`,
    fps: Number(fps) || 60,
    scale: Number(scale) || 1.0,
    display_id: Number(displayId) || 0,
    max_width: Number(maxWidth) || 2560,
  };
  if (Array.isArray(crop) && crop.length === 4) args.crop = crop.map(Number);
  return coreV2Call("rec_start", args, 8_000);
}

export async function v2RecStop({ wid, recId } = {}) {
  return coreV2Call("rec_stop", {
    window_id: Number(wid) || 0,
    rec_id: recId || `r${wid || "main"}`,
  }, 15_000);
}

export async function v2WindowCapture({ wid, path, scale = 2.0, maxDim = 1280, quality = 0.72 } = {}) {
  return coreV2Call("window_capture", {
    window_id: Number(wid) || 0,
    path: String(path || ""),
    scale: Number(scale) || 2.0,
    max_dim: Number(maxDim) || 0,
    quality: Number(quality) || 0.72,
  }, 8_000);
}

export async function v2WindowOcr({ wid, scale = 2.0, accurate = true, includeIcons, groupBlocks = false, roi = null, languages = ["vi-VN", "en-US"], minConfidence = 0.25, query = "", savePath = "", maxDim = 1280, quality = 0.72 } = {}) {
  const hasRoi = Array.isArray(roi) && roi.length === 4;
  const incIcons = includeIcons !== undefined ? !!includeIcons : (!hasRoi && !groupBlocks);
  const args = {
    window_id: Number(wid) || 0,
    scale: Number(scale) || 2.0,
    accurate: accurate !== false,
    include_icons: incIcons,
    group_blocks: !!groupBlocks,
    languages: Array.isArray(languages) && languages.length ? languages : ["vi-VN", "en-US"],
    min_confidence: Number(minConfidence) || 0.25,
    query: String(query || ""),
    save_path: String(savePath || ""),
    max_dim: Number(maxDim) || 1280,
    quality: Number(quality) || 0.72,
  };
  if (hasRoi) args.roi = roi.map(Number);
  return coreV2Call("window_ocr", args, 25_000);
}

export async function v2FileOcr({ path, accurate = true, groupBlocks = false, roi = null, languages = ["vi-VN", "en-US"], minConfidence = 0.25, query = "" } = {}) {
  const args = {
    path: String(path || ""),
    accurate: accurate !== false,
    group_blocks: !!groupBlocks,
    languages: Array.isArray(languages) && languages.length ? languages : ["vi-VN", "en-US"],
    min_confidence: Number(minConfidence) || 0.25,
    query: String(query || ""),
  };
  if (Array.isArray(roi) && roi.length === 4) args.roi = roi.map(Number);
  return coreV2Call("file_ocr", args, 25_000);
}

export async function v2ImageDecodeRgb({ path, width = 400, height = 400, outRawPath = "" } = {}) {
  const args = {
    path: String(path || ""),
    width: Math.max(8, Math.min(1600, Math.round(Number(width) || 400))),
    height: Math.max(8, Math.min(1600, Math.round(Number(height) || 400))),
  };
  if (outRawPath) args.out_raw_path = String(outRawPath);
  return coreV2Call("image_decode_rgb", args, 15_000);
}

export async function v2WindowSampleRgb({ wid, points = [] } = {}) {
  return coreV2Call("window_sample_rgb", {
    window_id: Number(wid) || 0,
    points: (points || []).map((p) => [Number(p[0]) || 0, Number(p[1]) || 0]),
  }, 8_000);
}
