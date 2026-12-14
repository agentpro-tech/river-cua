// RIVER CUA — Core cross-platform UI driver (macOS AX/SkyLight, Windows UIA/Win32, Android ADB).
import { execFile as execFileCb, spawn } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolveApp, frontApp, bundleIdOf } from "./apps.js";
import { mkdirSync } from "node:fs";
import { axCall, axReady, lastHidSentAt } from "./ax.js";
import {
  coreV2Call, coreV2Ready, coreV2Status, v2Click, v2Drag, v2Key, v2Type,
  v2StrokeBatch, v2StrokeInterleave, v2AutoPace, v2AxDelta,
  v2VerifyRoi, v2GpuSsim, v2ReflexStart, v2ReflexStop, v2RecStart, v2RecStop,
  v2WindowCapture, v2WindowOcr,
} from "./core-v2.js";
import {
  markOpaqueSurface, isOpaqueSurface, getBgInputProfile, recordBgInputResult,
  withPoliteHidLease, acquirePoliteHidLease, checkPoliteLeaseAlive, releasePoliteHidLease,
  isSensitiveFilePath, checkVisualTargetSafety, recordUserInterruption,
} from "./polite-hid.js";
import {
  isAndroidTarget, androidDevices, androidObserve, androidClick, androidType,
  androidKey, androidScroll, androidDrag, androidDeepLink, androidSteps,
} from "./android-adb.js";
import {
  isWindowsTarget, windowsTargets, windowsObserve, windowsLook, windowsClick, windowsType,
  windowsKey, windowsMenu, windowsScroll, windowsDrag, windowsZoom, windowsLaunch,
  windowsWindowControl, windowsSteps,
} from "./windows-cua.js";
import {
  vdisplayStart, vdisplayMoveWindow, vdisplayRestoreWindow, vdisplayStatus, vdisplayStop,
} from "./vdisplay-bridge.js";
import { screenLocked, LOCKED_HINT } from "./lockstate.js";
const UTF8_ENV = { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };
import { mayTakeFront, backgroundOnlyError, idleSeconds } from "./background.js";
import { effectsData, lineBreakFor, classify, mustApprove } from "./effects.js";
import { macData } from "./mac.js";
import { agentTitle } from "./context.js";
import { cuaAppName } from "./mac.js";
import { parseLsappinfo, firstAsn } from "./lsappinfo.js";

// Consequence gate hook (registered by standalone runtime or host via setEffectGate).
let effectGate = null;
export function setEffectGate(fn) { effectGate = typeof fn === "function" ? fn : null; }
async function noGate(q) {
  const D = effectsData(), r = classify(D, q);
  if (r.level === "secret") return { ok: false, blocked: true, secret_field: true, error: D.texts.secret };
  return mustApprove(r.level) ? { ok: false, blocked: true, effect: r.level, error: `no approval gate is plugged in, and this action (${r.level}) needs the owner's approval` } : null;
}
const gate = async (q) => (effectGate ? effectGate(q) : noGate(q));
export const _gateForTest = (q) => gate(q);

const execFile = promisify(execFileCb);
const CUA = () => macData().drivers.cuaDriver;
const CUA_APP = () => macData().drivers.cuaApp;
const snapshots = new Map();   // `${bundleId}:${windowId}` (and `${bundleId}` latest fallback) → snapshot
const bundleCache = new Map();
const pidKeyQueues = new Map(); // per-PID micro-mutex for shared-PID postToPid keyboard bursts (prevents cross-window text bleed!)
async function withPidKeyLock(pid, fn) {
  const k = Number(pid) || 0;
  if (!k) return fn();
  const prev = pidKeyQueues.get(k) || Promise.resolve();
  let release;
  const next = new Promise((r) => { release = r; });
  pidKeyQueues.set(k, prev.then(() => next, () => next));
  await prev.catch(() => {});
  try { return await fn(); } finally {
    release();
    if (pidKeyQueues.get(k) === next) pidKeyQueues.delete(k);
  }
}
function saveSnapshot(bundleId, windowId, snap) {
  if (!bundleId || !snap) return;
  if (windowId) snapshots.set(`${bundleId}:${windowId}`, snap);
  snapshots.set(bundleId, snap);
}
function clearSnapshot(bundleId, windowId) {
  if (!bundleId) return;
  if (windowId) snapshots.delete(`${bundleId}:${windowId}`);
  snapshots.delete(bundleId);
}

// Optional external cua-driver session label (only used when cua-driver fallback is active).
const SESSION = () => String(agentTitle() || "cua").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "cua";
const SESSION_TOOLS = new Set(["get_window_state", "click", "type_text", "press_key", "invoke_menu", "get_cursor_position",
  "set_agent_cursor_enabled", "set_agent_cursor_motion", "start_session", "scroll", "double_click", "hotkey", "move_cursor"]);
async function riverCursor(raw = false) {
  const call = raw ? cuaRaw : cua;
  await call("set_agent_cursor_enabled", { session: SESSION(), enabled: true }, 3_000);
  await call("set_agent_cursor_motion", { session: SESSION(), glide_duration_ms: 240, dwell_after_click_ms: 70, idle_hide_ms: 1500 }, 3_000);
}
// Optional cursor hint position for external cua-driver fallback.
let cursorScale = 0, cursorReady = false;
export async function showRiverCursor({ pid, window_id, x, y, frame } = {}) {
  if (!pid || !window_id || !frame) return { ok: false };
  if (!cursorReady) { cursorReady = true; await riverCursor().catch(() => {}); }
  if (!cursorScale) { const r = await cua("get_screen_size", {}, 3_000); cursorScale = Number(r?.scale_factor) || 2; }
  return cua("move_cursor", { target: { kind: "window", pid, window_id }, x: Math.round((x - frame.x) * cursorScale), y: Math.round((y - frame.y) * cursorScale) }, 4_000);
}

async function cua(tool, args = {}, timeoutMs = 8_000) {
  if (SESSION_TOOLS.has(tool) && !args.session) args = { ...args, session: SESSION() };
  let r = await cuaRaw(tool, args, timeoutMs);
  if (tool !== "start_session" && r?.code === "daemon_not_running") {
    const err = await ready();
    if (!err) r = await cuaRaw(tool, args, timeoutMs);
  }
  if (tool !== "start_session" && /session '[^']+' has ended/.test(JSON.stringify(r).slice(0, 400))) {
    await cuaRaw("start_session", { session: SESSION() }, 5_000);
    await riverCursor(true);
    return cuaRaw(tool, args, timeoutMs);
  }
  return r;
}
async function cuaRaw(tool, args, timeoutMs) {
  try {
    const { stdout } = await execFile(CUA(), ["call", tool, JSON.stringify(args)], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (err) {
    try { return JSON.parse(err.stdout); } catch {}
    const msg = String(err.stderr || err.message || err).trim();
    if (/daemon is not running/i.test(msg)) return { code: "daemon_not_running", error: msg.slice(0, 200) };
    return { code: err.killed ? "timeout" : "cli_error", error: msg.slice(0, 300) };
  }
}
const sc = (r) => r?.structuredContent || r;
const cuaError = (r) => {
  const s = sc(r);
  if (!s) return "empty answer from cua-driver";
  if (s.status === "refused" || s.refusal) return `${s.refusal?.code || "refused"}: ${s.refusal?.message || ""}`.slice(0, 300);
  if (s.code && s.code !== "ok") return `${s.code}${s.error ? ": " + s.error : ""}${s.suggestion ? " (" + s.suggestion + ")" : ""}`;
  if (s.isError || s.error) return String(s.error || s.message || "cua-driver error").slice(0, 300);
  return null;
};

async function ensureDaemon() {
  try {
    const { stdout } = await execFile(CUA(), ["status"], { timeout: 3_000 });
    if (/is running/i.test(stdout)) return true;
  } catch {}
  // Launch external cua-driver app via LaunchServices if installed as fallback.
  try { await execFile("open", ["-g", "-a", CUA_APP(), "--args", "serve"], { timeout: 5_000 }); } catch {}
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { if (/is running/i.test((await execFile(CUA(), ["status"], { timeout: 2_000 })).stdout)) return true; } catch {}
  }
  return false;
}

async function permissionProblem() {
  try {
    const { stdout } = await execFile(CUA(), ["permissions", "status"], { timeout: 4_000 });
    if (/Accessibility:\s*❌/.test(stdout)) return `${cuaAppName()} does not have Accessibility permission yet (System Settings › Privacy & Security › Accessibility)`;
  } catch {}
  return null;
}

let readyUntil = 0;
async function ready() {
  if (Date.now() < readyUntil) return null;
  if (!(await ensureDaemon())) return "cua-driver daemon would not start";
  const perm = await permissionProblem();
  if (perm) return perm;
  await cua("start_session", {}, 5_000);
  await riverCursor();
  readyUntil = Date.now() + 60_000;
  return null;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function pidOf(bundleId) {
  try {
    const asn = firstAsn((await execFile("lsappinfo", ["find", `bundleid=${bundleId}`], { timeout: 2_000 })).stdout);
    if (!asn) return null;
    const info = (await execFile("lsappinfo", ["info", "-only", "pid", asn], { timeout: 2_000 })).stdout;
    return parseLsappinfo(info).pid;
  } catch { return null; }
}

const fold = (x) => String(x || "").normalize("NFC").toLowerCase().trim();
export async function runningApp(query) {
  const q = fold(query);
  if (!q) return null;
  // Fast native path: check running process by exact name (supports bare Swift/Python/SDL binaries without .app Info.plist!)
  try {
    const { stdout } = await execFile("/usr/bin/pgrep", ["-x", String(query).trim()], { timeout: 2_000 });
    const p = Number(stdout.trim().split("\n")[0]);
    if (p && alive(p)) {
      const asn = firstAsn((await execFile("lsappinfo", ["find", `pid=${p}`], { timeout: 2_000 }).catch(() => ({ stdout: "" }))).stdout);
      const info = asn ? parseLsappinfo((await execFile("lsappinfo", ["info", "-only", "bundleID", "-only", "name", "-only", "pid", asn], { timeout: 2_000 }).catch(() => ({ stdout: "" }))).stdout) : null;
      return { bundleId: info?.bundle_id || `pid:${p}`, pid: p, name: info?.name || String(query).trim(), title: null };
    }
  } catch {}
  if (await ready()) return null;
  const all = sc(await cua("list_windows", {}, 5_000));
  const ws = (all.windows || []).filter((w) => (w.layer === 0 || w.layer === undefined) && w.pid);
  const byName = ws.find((w) => fold(w.app_name) === q) || ws.find((w) => fold(w.app_name).includes(q));
  const byTitle = byName ? null : ws.find((w) => fold(w.title).includes(q));
  const w = byName || byTitle;
  if (!w) return null;
  try {
    const asn = firstAsn((await execFile("lsappinfo", ["find", `pid=${w.pid}`], { timeout: 2_000 })).stdout);
    const info = asn ? parseLsappinfo((await execFile("lsappinfo", ["info", "-only", "bundleID", "-only", "name", "-only", "pid", asn], { timeout: 2_000 })).stdout) : null;
    return { bundleId: info?.bundle_id || `pid:${w.pid}`, pid: w.pid, name: info?.name || w.app_name || String(query).trim(), title: byTitle ? w.title : null };
  } catch {
    return { bundleId: `pid:${w.pid}`, pid: w.pid, name: w.app_name || String(query).trim(), title: byTitle ? w.title : null };
  }
}

async function target(appQuery, { reuse = false, title, window_id } = {}) {
  let bundleId = null, forcedPid = 0, resolvedName = null;
  const wantWid = Number(window_id) || 0;
  if (!appQuery || !String(appQuery).trim()) {
    const f = await frontApp();
    if (!f?.bundle_id || !f?.pid) return { error: "could not determine frontmost app" };
    bundleId = f.bundle_id; forcedPid = f.pid; resolvedName = f.name;
  } else if (/^pid:(\d+)$/i.test(String(appQuery).trim())) {
    forcedPid = Number(String(appQuery).trim().slice(4));
    bundleId = `pid:${forcedPid}`;
    resolvedName = title || bundleId;
  } else if (/^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/i.test(appQuery)) {
    bundleId = appQuery;
  } else {
    const app = resolveApp(appQuery);
    if (app) {
      resolvedName = app.name;
      bundleId = bundleCache.get(app.path) || (await bundleIdOf(app.path));
      bundleCache.set(app.path, bundleId);
    } else {
      // Support Electron/dev apps running outside /Applications by matching running processes.
      const r = await runningApp(appQuery);
      if (!r) return { error: `no app matching "${appQuery}" (not installed, and no open window with that app or window name; window_list shows what is open)` };
      bundleId = r.bundleId; forcedPid = r.pid || 0; resolvedName = r.name || appQuery;
      if (!title && r.title) title = r.title;
    }
  }
  const snap = reuse ? snapshotFor(bundleId, wantWid) : null;
  if (snap && alive(snap.pid) && (!wantWid || snap.window_id === wantWid) && (!title || fold(snap.title || "").includes(fold(title)))) {
    return { bundleId, pid: snap.pid, windowId: snap.window_id, name: snap.name || resolvedName || appQuery, winTitle: snap.title || "" };
  }
  const runningPid = forcedPid || (await pidOf(bundleId));
  // Fast native AX window resolution (~3ms, zero cua-driver CLI overhead!)
  if (runningPid && await axReady()) {
    const r = await axCall("windows", { pid: runningPid }, 3_000);
    if (r?.ok && Array.isArray(r.windows) && r.windows.length) {
      if (wantWid) {
        const exact = r.windows.find((w) => Number(w.window_id) === wantWid);
        if (exact) return { bundleId, pid: runningPid, windowId: Number(exact.window_id), name: resolvedName || appQuery, winTitle: exact.title || "" };
      }
      const sized = r.windows.filter((w) => Number(w.window_id) > 0 && (w.frame?.w || 0) > 100 && (w.frame?.h || 0) > 100);
      const pool = sized.length ? sized : r.windows.filter((w) => Number(w.window_id) > 0);
      const titled = title ? pool.filter((w) => String(w.title || "").toLowerCase().includes(String(title).toLowerCase())) : [];
      const area = (w) => (w.frame?.w || 0) * (w.frame?.h || 0);
      const win = (titled.length ? titled : pool).sort((a, b) => (a.minimized ? 1 : 0) - (b.minimized ? 1 : 0) || area(b) - area(a))[0];
      if (win) {
        // Matrix Gap #6: politely unminimize minimized target window via background AX attribute!
        if (win.minimized) {
          await axCall("window", { pid: runningPid, window_id: Number(win.window_id), action: "unminimize" }, 2_000).catch(() => {});
          await sleep(160);
        }
        return { bundleId, pid: runningPid, windowId: Number(win.window_id), name: resolvedName || appQuery, winTitle: win.title || "", screenScale: win.screen_scale || 2 };
      }
    }
  }
  const notReady = await ready();
  if (notReady) return { error: notReady };
  let launched, win;
  for (let attempt = 0, t0 = Date.now(); ; attempt++) {
    if (runningPid) {
      const all = sc(await cua("list_windows", {}, 5_000));
      launched = { pid: runningPid, name: resolvedName, windows: (all.windows || []).filter((w) => w.pid === runningPid) };
      launched.name = launched.windows[0]?.app_name || resolvedName || null;
    } else {
      launched = sc(await cua("launch_app", { bundle_id: bundleId }, 12_000));
      const err = cuaError(launched);
      if (err) return { error: `launch_app: ${err}` };
    }
    const wins = (launched.windows || []).filter((w) => (w.layer === 0 || w.layer === undefined) && (w.bounds?.width || 0) > 100 && (w.bounds?.height || 0) > 100);
    const area = (w) => (w.bounds?.width || 0) * (w.bounds?.height || 0);
    const titled = title ? wins.filter((w) => String(w.title || "").toLowerCase().includes(String(title).toLowerCase())) : [];
    win = (titled.length ? titled : wins).sort((a, b) => (b.is_on_screen === true) - (a.is_on_screen === true) || area(b) - area(a))[0];
    if (win || Date.now() - t0 > 3_000) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!win) return { error: `${launched.name || bundleId} is running but has no window to work in` };
  return { bundleId, pid: launched.pid, windowId: win.window_id, name: launched.name || resolvedName || appQuery, winTitle: win.title || "" };
}

let fronting = 0;
let briefFrontCount = 0;
async function fastCursorAndFront() {
  if (await coreV2Ready()) {
    const r = await coreV2Call("cursor", {}, 1_500);
    if (r?.ok) return { x: r.x, y: r.y, front_pid: r.front_pid || null, fast: true };
  }
  if (await axReady()) {
    const [c, f] = await Promise.all([axCall("cursor", {}, 1_500), frontApp()]);
    return { x: c?.x, y: c?.y, front_pid: f?.pid || null, front: f, fast: false };
  }
  const [c, f] = await Promise.all([cua("get_cursor_position", {}, 3_000).then(sc), frontApp()]);
  return { x: c?.x, y: c?.y, front_pid: f?.pid || null, front: f, fast: false };
}
async function ownerTouchedSince(t0) {
  const idle = await idleSeconds();
  if (idle === null) return false;
  const lastInput = Date.now() - idle * 1000;
  if (lastInput < t0) return false;
  const river = lastHidSentAt();
  return !(river && Math.abs(lastInput - river) < 800);
}
async function guardL7(fn, watchMs = 60) {
  const c0 = await fastCursorAndFront();
  const pid0 = c0.front_pid || null;
  let front0 = c0.front || null;
  const getFront0 = async () => front0 || (front0 = await frontApp());
  const t0 = Date.now();
  const bf0 = briefFrontCount;
  // Read-only fast path (watchMs <= 0): zero polling delay, still verifies cursor & front_pid before/after.
  if (watchMs <= 0) {
    let out;
    try { out = await fn(); } finally { fronting = 0; }
    const c1 = await fastCursorAndFront();
    const unchanged = (pid0 && c1.front_pid) ? (pid0 === c1.front_pid) : true;
    out.front_unchanged = unchanged;
    if (!unchanged) {
      const f1 = c1.front || (await frontApp());
      if (f1.bundle_id !== out.app_bundle) out.front_changed_by_user = f1.name;
    }
    delete out.app_bundle;
    if (c0?.x !== undefined && c1?.x !== undefined) out.cursor_moved = Math.abs(c0.x - c1.x) + Math.abs(c0.y - c1.y) > 1;
    return out;
  }
  let done = false, stolen = null, restores = 0, restoredOk = true, ownerMoved = false;
  const watcher = (async () => {
    let endAt = Infinity;
    while (!ownerMoved) {
      if (done && endAt === Infinity) {
        const w = stolen ? Math.max(watchMs, 450) : watchMs;
        endAt = Date.now() + w;
      }
      if (Date.now() >= endAt) break;
      if (pid0 && !fronting) {
        const cur = await fastCursorAndFront();
        if (cur.front_pid && cur.front_pid !== pid0) {
          if (await ownerTouchedSince(t0)) { ownerMoved = true; break; }
          const f = cur.front || (await frontApp());
          stolen = stolen || f; restores++;
          let ok = (await axCall("activate", { pid: pid0 }, 2_000)).ok === true;
          if (!ok) ok = !cuaError(sc(await cua("bring_to_front", { pid: pid0 }, 4_000)));
          restoredOk = restoredOk && ok;
          if (restores > 20) break;
        }
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  })();
  let out;
  try { out = await fn(); } finally { done = true; fronting = 0; }
  await watcher;
  if (stolen) {
    const f0 = await getFront0();
    out.focus_restored = { from: stolen.name, to: f0.name, ok: restoredOk, times: restores };
  }
  const c1 = await fastCursorAndFront();
  const unchanged = (pid0 && c1.front_pid) ? (pid0 === c1.front_pid) : true;
  out.front_unchanged = unchanged;
  if (!unchanged) {
    const f1 = c1.front || (await frontApp());
    if (ownerMoved || f1.bundle_id !== out.app_bundle) out.front_changed_by_user = f1.name;
  }
  delete out.app_bundle;
  if (c0?.x !== undefined && c1?.x !== undefined) out.cursor_moved = Math.abs(c0.x - c1.x) + Math.abs(c0.y - c1.y) > 1;
  return out;
}

// RIVER CUA v2: optional Zero-Copy SCStream ROI visual verification around any action (<0.5ms compare).
async function withRoiVerify({ wid, pid, verify_after, verify_roi, roi_min_pixels, roi_threshold }, fn) {
  const want = !!(verify_after || (Array.isArray(verify_roi) && verify_roi.length === 4));
  if (!want || !wid || !(await coreV2Ready())) return fn();
  let roi = Array.isArray(verify_roi) && verify_roi.length === 4 ? verify_roi.map(Number) : null;
  if (!roi) {
    const f = await windowFrame(pid, wid).catch(() => null);
    roi = f ? [0, 0, Math.max(16, Math.round(f.w)), Math.max(16, Math.round(f.h))] : [0, 0, 640, 480];
  }
  const base = await v2VerifyRoi({ wid, roi, saveBaseline: true, keepStream: true });
  const out = await fn();
  if (!out?.ok || !base?.ok) return out;
  await new Promise((r) => setTimeout(r, 120));
  const diff = await v2VerifyRoi({
    wid, roi, saveBaseline: false,
    minPixels: Number(roi_min_pixels) || 5,
    threshold: Number(roi_threshold) || 15,
    keepStream: false,
  });
  if (diff?.ok) {
    out.visual_verify = {
      verified: !!diff.verified,
      changed_pixels: diff.changed_pixels,
      total_pixels: diff.total_pixels,
      changed_ratio: diff.changed_ratio,
      mean_delta_rgb: diff.mean_delta_rgb,
      ms: diff.ms,
      roi,
    };
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Compact AX snapshot formatter & semantic matcher (RIVER CUA v2.1)
const EMPTY_CONTAINER_ROLES = new Set([
  "AXRow", "AXCell", "AXGroup", "AXScrollArea", "AXSplitGroup", "AXOutline",
  "AXTable", "AXList", "AXToolbar", "AXScrollBar", "AXColumn", "AXLayoutArea", "AXLayoutItem",
]);
function formatCompactElements(raw = [], { query = "", limit = 80 } = {}) {
  const q = query ? String(query).toLowerCase() : "";
  return raw
    .filter((e) => {
      if (!e.label && !e.value && EMPTY_CONTAINER_ROLES.has(e.role)) return false;
      return !q || `${e.label || ""} ${e.value || ""}`.toLowerCase().includes(q);
    })
    .slice(0, limit)
    .map((e) => ({
      i: e.i,
      role: e.role,
      ...(e.label ? { label: String(e.label).slice(0, 60) } : {}),
      ...(e.value ? { value: String(e.value).slice(0, 80) } : {}),
      ...(e.enabled === false ? { enabled: false } : {}),
      ...(e.popup ? { opens_list: true } : {}),
    }));
}

async function readCompactTree(t, { max_elements = 500, query = "", limit = 80 } = {}) {
  if (!(await axReady())) return null;
  const r = await axCall("tree", { pid: t.pid, window_id: t.windowId, max: Math.min(Number(max_elements) || 500, 600) }, 6_000);
  if (!r?.ok || !(r.elements || []).length) return null;
  const snap = {
    via: "ax",
    pid: t.pid,
    window_id: t.windowId,
    name: t.name,
    title: t.winTitle || "",
    els: new Map(r.elements.map((e) => [e.i, e])),
    list: r.elements,
    texts: r.texts || [],
    gen: r.gen,
    at: Date.now(),
  };
  saveSnapshot(t.bundleId, t.windowId, snap);
  return {
    snap,
    compact: {
      elements: formatCompactElements(r.elements, { query, limit }),
      texts: (r.texts || []).slice(0, 120),
      total: r.elements.length,
    },
  };
}

// Local Apple Silicon Vision OCR + ROI Crop + Y-Cluster Block Grouping + Unlabeled Icon Detector (zero hardcode, 0 focus steal!)
async function readOcrTree(t, { query = "", limit = 120, accurate = true, include_icons, roi = null, group_blocks = false, min_confidence = 0.25, languages } = {}) {
  if (!t?.windowId || !(await coreV2Ready())) return null;
  const hasRoi = Array.isArray(roi) && roi.length === 4;
  const incIcons = include_icons !== undefined ? !!include_icons : (!hasRoi && !group_blocks);
  const r = await v2WindowOcr({
    wid: t.windowId,
    accurate,
    includeIcons: incIcons,
    groupBlocks: !!group_blocks,
    roi: hasRoi ? roi : null,
    minConfidence: min_confidence,
    languages,
    query: "",
  });
  if (!r?.ok || !Array.isArray(r.items)) return null;
  const textEls = r.items.map((it, idx) => ({
    i: it.i ?? idx,
    role: "AXOCRText",
    label: String(it.text || ""),
    value: String(it.text || ""),
    frame: it.frame || null,
    local_frame: it.local_frame || null,
    cx: it.cx,
    cy: it.cy,
    rx: it.rx,
    ry: it.ry,
    conf: it.conf,
    enabled: true,
  }));
  const iconEls = (Array.isArray(r.icons) ? r.icons : []).map((ic, idx) => ({
    i: ic.i ?? (textEls.length + idx),
    role: "AXVisualIcon",
    label: String(ic.label || `icon_${idx + 1}`),
    region: ic.region || "",
    frame: ic.frame || null,
    local_frame: ic.local_frame || null,
    cx: ic.cx,
    cy: ic.cy,
    rx: ic.rx,
    ry: ic.ry,
    enabled: true,
  }));
  const list = [...textEls, ...iconEls];
  const texts = textEls.map((e) => e.label).filter(Boolean);
  const blocks = Array.isArray(r.blocks) ? r.blocks : null;
  markOpaqueSurface(t.bundleId, { wid: t.windowId, frame: r.frame, ocrCount: textEls.length, iconCount: iconEls.length });
  const snap = {
    via: "ocr",
    opaque: true,
    pid: t.pid,
    window_id: t.windowId,
    name: t.name,
    title: t.winTitle || "",
    frame: r.frame || null,
    els: new Map(list.map((e) => [e.i, e])),
    list,
    texts,
    blocks,
    gen: Date.now(),
    at: Date.now(),
  };
  saveSnapshot(t.bundleId, t.windowId, snap);
  const q = query ? String(query).toLowerCase() : "";
  const compactElements = list
    .filter((e) => !q || e.label.toLowerCase().includes(q) || String(e.region || "").toLowerCase().includes(q))
    .slice(0, limit)
    .map((e) => ({
      i: e.i,
      role: e.role,
      label: e.label.slice(0, 80),
      ...(e.region ? { region: e.region } : {}),
      ...(e.conf !== undefined ? { conf: e.conf } : {}),
      cx: e.cx,
      cy: e.cy,
      rx: e.rx,
      ry: e.ry,
    }));
  const compactBlocks = blocks
    ? blocks
      .filter((b) => !q || String(b.text || "").toLowerCase().includes(q))
      .slice(0, limit)
    : undefined;
  return {
    snap,
    compact: {
      elements: compactElements,
      texts: texts.slice(0, 140),
      ...(compactBlocks ? { blocks: compactBlocks, block_count: compactBlocks.length } : {}),
      total: list.length,
      icon_count: iconEls.length,
      frame: r.frame || null,
      image_size: r.image_size || null,
      ...(r.ocr_image_size ? { ocr_image_size: r.ocr_image_size } : {}),
      ...(r.roi ? { roi: r.roi } : {}),
      ...(r.capture_ms !== undefined ? { capture_ms: r.capture_ms } : {}),
      ocr_ms: r.ocr_ms,
      opaque_surface: true,
    },
  };
}

// Universal surface reader: AX first (~15ms), automatic local Vision OCR fallback when window is opaque (<=2 AX nodes, 0 texts)!
async function readWindowSurface(t, opts = {}) {
  if (opts.ocr || (Array.isArray(opts.roi) && opts.roi.length === 4)) {
    const o = await readOcrTree(t, opts);
    if (o) return o;
  }
  const tr = await readCompactTree(t, opts);
  const axRich = tr && (tr.snap.list.length > 2 || (tr.snap.texts || []).length > 0);
  if (axRich) return tr;
  const ocr = await readOcrTree(t, opts);
  if (ocr && (ocr.snap.list.length > 0 || !tr)) return ocr;
  return tr;
}

// Fast ~5ms opaque-surface check when an agent calls cua_act(click/type/scroll/steps) directly WITHOUT a prior cua_observe!
async function ensureOpaqueChecked(t) {
  if (!t?.bundleId || !t?.pid || !t?.windowId) return false;
  if (isOpaqueSurface(t.bundleId)) return true;
  if (getBgInputProfile(t.bundleId) !== null) return false;
  if (!(await axReady())) return false;
  const r = await axCall("tree", { pid: t.pid, window_id: t.windowId, max: 6 }, 1_200).catch(() => null);
  const nodes = Array.isArray(r?.elements) ? r.elements.length : 0;
  const texts = Array.isArray(r?.texts) ? r.texts.length : 0;
  if (r?.ok && nodes <= 2 && texts === 0) {
    markOpaqueSurface(t.bundleId, { wid: t.windowId, probed_direct: true });
    return true;
  }
  return false;
}

async function attachObserveAfter(t, out, { observe_after, settle_ms = 80, max_elements = 500 } = {}) {
  if (!observe_after || !out?.ok) return out;
  if (settle_ms > 0) await sleep(settle_ms);
  const tr = await readWindowSurface(t, { max_elements, limit: 140 });
  if (tr?.compact) out.observe = tr.compact;
  return out;
}

const ROLE_ALIASES = {
  button: ["axbutton", "axmenubutton", "axpopupbutton", "axradiobutton", "axdisclosuretriangle"],
  textfield: ["axtextfield", "axcombobox", "axsearchfield", "axtextarea"],
  input: ["axtextfield", "axsearchfield", "axcombobox", "axtextarea"],
  search: ["axsearchfield", "axtextfield", "axcombobox"],
  searchfield: ["axsearchfield", "axtextfield"],
  textarea: ["axtextarea", "axtextfield", "axwebarea"],
  editor: ["axtextarea", "axtextfield", "axwebarea"],
  document: ["axtextarea", "axwebarea", "axtextfield"],
  checkbox: ["axcheckbox"],
  radio: ["axradiobutton"],
  tab: ["axradiobutton", "axtab", "axbutton"],
  row: ["axrow", "axoutlinerow", "axcell", "axbutton", "axgroup", "axstatictext"],
  cell: ["axcell", "axrow", "axoutlinerow", "axbutton", "axstatictext"],
  item: ["axmenuitem", "axrow", "axoutlinerow", "axcell", "axbutton", "axstatictext"],
  menu: ["axmenuitem", "axmenubutton", "axpopupbutton"],
  menuitem: ["axmenuitem"],
  popup: ["axpopupbutton", "axmenubutton"],
  link: ["axlink"],
  statictext: ["axstatictext", "axheading"],
  heading: ["axheading", "axstatictext"],
  text: ["axstatictext", "axheading", "axtextarea", "axtextfield"],
};
const INTERACTIVE_ROLES = new Set([
  "axbutton", "axmenubutton", "axpopupbutton", "axmenuitem", "axcheckbox", "axradiobutton",
  "axdisclosuretriangle", "axlink", "axtab", "axrow", "axoutlinerow", "axcell", "axtextfield", "axtextarea", "axsearchfield",
]);
const SYMBOL_ALIASES = {
  "*": ["×", "multiply", "times"],
  "×": ["*", "multiply", "times"],
  "multiply": ["×", "*", "times"],
  "/": ["÷", "divide"],
  "÷": ["/", "divide"],
  "divide": ["÷", "/"],
  "-": ["−", "–", "subtract", "minus"],
  "−": ["-", "subtract", "minus"],
  "subtract": ["−", "-", "minus"],
  "+": ["add", "plus"],
  "add": ["+", "plus"],
  "=": ["equals", "equal"],
  "equals": ["=", "equal"],
  "c": ["clear", "all clear", "ac"],
  "ac": ["all clear", "clear", "c"],
  "clear": ["all clear", "ac", "c"],
  "all clear": ["clear", "ac", "c"],
};

function normText(s) {
  return String(s || "").normalize("NFC").replace(/[\u200e\u200f]/g, "").trim().toLowerCase();
}
function stripPunct(s) {
  return normText(s).replace(/…/g, "...").replace(/\.\.\.$/g, "").replace(/\s+/g, " ").trim();
}
function roleScore(elRole, wantRole) {
  if (!wantRole) return { ok: true, bonus: 0 };
  const er = String(elRole || "").toLowerCase();
  const wr = String(wantRole || "").toLowerCase().trim();
  const bare = wr.replace(/^ax/, "");
  if (er === wr || er === `ax${bare}`) return { ok: true, bonus: 25 };
  const list = ROLE_ALIASES[bare];
  if (list) {
    const idx = list.indexOf(er);
    if (idx >= 0) return { ok: true, bonus: Math.max(2, 16 - idx * 4) };
  }
  return { ok: false, bonus: 0 };
}

function findInTree(elements = [], spec = {}, { intent = "any" } = {}) {
  if (!Array.isArray(elements) || !elements.length) return null;
  const rawIdx = spec.element_index ?? spec.i ?? spec.index;
  if (rawIdx !== undefined && rawIdx !== null && rawIdx !== "") {
    const num = Number(rawIdx);
    if (Number.isFinite(num)) return elements.find((e) => e.i === num) || null;
  }
  const wantLabel = spec.label ?? spec.name ?? spec.title ?? "";
  const wantValue = spec.value ?? "";
  const wantRole = spec.role ?? "";
  const wantN = normText(wantLabel);
  const wantBare = stripPunct(wantLabel);
  const wantValN = normText(wantValue);
  const aliases = wantN ? (SYMBOL_ALIASES[wantN] || []) : [];
  const nth = Math.max(0, Number(spec.nth) || 0);
  const nearQ = normText(spec.near ?? spec.near_text ?? "");
  if (!wantN && !wantValN && !wantRole) return null;

  // Optional spatial anchor: prefer controls positioned right near/below anchor text (feeds, chat threads, tables!)
  let anchorFrame = null;
  if (nearQ) {
    const anc = elements.find((x) => x.frame && normText(`${x.label || ""} ${x.value || ""}`).includes(nearQ));
    if (anc?.frame) anchorFrame = anc.frame;
  }

  const scored = [];
  for (let pos = 0; pos < elements.length; pos++) {
    const e = elements[pos];
    const rs = roleScore(e.role, wantRole);
    if (!rs.ok) continue;
    const lab = normText(e.label);
    const labBare = stripPunct(e.label);
    const val = normText(e.value);
    const er = String(e.role || "").toLowerCase();
    let score = rs.bonus;
    if (wantN) {
      if (lab === wantN) score += 120;
      else if (labBare === wantBare && wantBare.length > 0) score += 105;
      else if (aliases.length && (aliases.includes(lab) || aliases.includes(labBare))) score += 95;
      else if (val === wantN) score += 85;
      else if (lab && new RegExp(`(^|\\b)${wantBare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\b|$)`, "i").test(labBare)) {
        score += 70 - Math.min(20, Math.max(0, lab.length - wantN.length));
      } else if (lab.includes(wantN)) {
        score += 50 - Math.min(20, Math.max(0, lab.length - wantN.length));
      } else if (val.includes(wantN)) {
        score += 35 - Math.min(15, Math.max(0, val.length - wantN.length));
      } else {
        continue;
      }
    }
    if (wantValN) {
      if (val === wantValN) score += 90;
      else if (val.includes(wantValN)) score += 45;
      else continue;
    }
    if (e.enabled !== false) score += 10;
    else score -= 30;
    if (e.frame && e.frame.w > 0 && e.frame.h > 0) score += 5;
    if (anchorFrame && e.frame) {
      const dy = (e.frame.y + e.frame.h / 2) - (anchorFrame.y + anchorFrame.h / 2);
      const dx = Math.abs((e.frame.x + e.frame.w / 2) - (anchorFrame.x + anchorFrame.w / 2));
      // Strongly prefer elements in the same card/row band (slightly above or up to 260px below anchor)
      if (dy >= -40 && dy <= 280) {
        score += Math.max(10, 140 - Math.round(Math.abs(dy) * 0.4) - Math.round(dx * 0.04));
      } else {
        score -= Math.min(80, Math.round(Math.abs(dy) * 0.15));
      }
    }
    if (intent === "click") {
      if (INTERACTIVE_ROLES.has(er)) score += 8;
      if (er === "axstatictext" || er === "axgroup") score -= 4;
    } else if (intent === "type") {
      if (er === "axtextfield" || er === "axtextarea") score += 18;
      else if (er === "axcombobox") score += 6;
      else if (er === "axsearchfield" && !/search/i.test(String(wantRole || wantLabel))) score -= 12;
      if (e.settable) score += 6;
    }
    scored.push({ e, score, pos });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score || a.pos - b.pos);
  return (scored[nth] || scored[0]).e;
}

export async function uiInspect(args = {}) {
  if (isAndroidTarget(args?.app)) {
    return androidObserve(args);
  }
  if (isWindowsTarget(args?.app)) {
    return windowsObserve(args);
  }
  // RIVER CUA v2 Live AX Shadow Tree (< 2ms delta observe, read-only, zero focus/cursor touch)
  if ((args?.delta || args?.since_gen !== undefined) && await coreV2Ready()) {
    const t = await target(args.app, { reuse: true, title: args.title });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const r = await v2AxDelta({ pid: t.pid, sinceGen: Number(args.since_gen) || 0 });
    if (r?.ok) {
      return {
        ok: true, tier: 2, engine: "river-core-v2", via: "live AX shadow delta (river-core-v2)",
        app: t.name, window_id: t.windowId, pid: t.pid,
        gen: r.gen, total_nodes: r.total_nodes, delta_count: r.delta_count,
        observer_events: r.observer_events, read_ms: r.read_ms, delta: r.delta,
        front_unchanged: true, cursor_moved: false,
      };
    }
  }
  return guardL7(() => uiInspectInner(args), 0);   // read-only: 0ms polling overhead, still verifies cursor & front_pid!
}
async function uiInspectInner({ app, query, max_elements, title, window_id, ocr, accurate, include_icons, roi, group_blocks, min_confidence, languages, include_panels } = {}) {
  const t = await target(app, { title, window_id });
  if (t.error) return { ok: false, tier: 2, error: t.error };
  const hasRoi = Array.isArray(roi) && roi.length === 4;
  // Skip XPC panel walk during explicit fast ROI OCR reads unless explicitly requested (saves ~25-40ms!)
  const wantPanels = include_panels !== undefined ? !!include_panels : !hasRoi;
  let xpcMeta = {};
  if (wantPanels && await axReady()) {
    const xp = await axCall("xpc_panels", {}, 2_000).catch(() => null);
    if (xp?.ok) {
      if (Array.isArray(xp.panels) && xp.panels.length) {
        xpcMeta.xpc_file_panels = xp.panels.map((p) => ({
          owner: p.owner, pid: p.pid, window_id: p.window_id, frame: p.frame,
          texts: (p.texts || []).slice(0, 20),
          elements: (p.elements || []).slice(0, 40).map((e) => ({ i: e.i, role: e.role, ...(e.label ? { label: e.label } : {}), ...(e.value ? { value: e.value } : {}) })),
        }));
      }
      if (Array.isArray(xp.security_dialogs) && xp.security_dialogs.length) {
        xpcMeta.security_dialogs = xp.security_dialogs;
      }
    }
  }
  // Explicit local Vision OCR + ROI + Y-cluster block grouping mode on any window (0 focus steal!)
  if (ocr || hasRoi) {
    const o = await readOcrTree(t, { query, limit: 160, accurate, include_icons, roi, group_blocks, min_confidence, languages });
    if (o) return { ok: true, tier: 2, via: "vision_ocr (river-core-v2, background)", app: t.name, window_id: t.windowId, ...o.compact, ...xpcMeta, app_bundle: t.bundleId };
  }
  const tr = await readCompactTree(t, { max_elements, query, limit: 80 });
  if (tr && (tr.snap.list.length > 2 || (tr.snap.texts || []).length > 0)) {
    return { ok: true, tier: 2, via: "ax", app: t.name, window_id: t.windowId, ...tr.compact, ...xpcMeta, app_bundle: t.bundleId };
  }
  // Universal zero-hardcode opaque-surface fallback: window is on-screen but exposes <= 2 AX nodes (video/mirror/remote/canvas)
  // -> immediately read visible text + optional blocks/icons via local Apple Vision (~60-110ms, 0 focus steal)!
  if (t.windowId && await coreV2Ready()) {
    const o = await readOcrTree(t, { query, limit: 160, accurate, include_icons, roi, group_blocks, min_confidence, languages });
    if (o && (o.compact.elements.length > 0 || o.compact.texts.length > 0)) {
      return { ok: true, tier: 2, via: "vision_ocr (river-core-v2, background)", app: t.name, window_id: t.windowId, ...o.compact, ...xpcMeta, app_bundle: t.bundleId };
    }
  }
  const notReady = await ready();
  if (notReady) return { ok: false, tier: 2, error: notReady };
  const args = { pid: t.pid, window_id: t.windowId, include_screenshot: false, max_elements: Math.min(Number(max_elements) || 150, 600) };
  if (query) args.query = String(query);
  const r = sc(await cua("get_window_state", args, 12_000));
  const err = cuaError(r);
  if (err) return { ok: false, tier: 2, error: `get_window_state: ${err}` };
  const ids = new Map((r.elements || []).filter((e) => e.element_index !== undefined).map((e) => [e.element_index, { role: e.role, label: e.label || "" }]));
  snapshots.set(t.bundleId, { pid: t.pid, window_id: t.windowId, snapshot_id: r.snapshot_id, name: t.name, ids, args: { ...args }, at: Date.now() });
  // Skip menu bar to avoid exposing OS Recent Items; menu navigation uses ui_menu.
  const isMenu = (e) => /^AXMenu/.test(e.role || "");
  const elements = (r.elements || []).filter((e) => e.element_index !== undefined && !isMenu(e)).slice(0, 80).map((e) => {
    const o = { i: e.element_index, role: e.role };
    if (e.label) o.label = String(e.label).slice(0, 60);
    if (e.value) o.value = String(e.value).slice(0, 60);
    return o;
  });
  const texts = [];
  let menuIndent = -1;
  for (const line of String(r.tree_markdown || "").split("\n")) {
    const indent = line.search(/\S/);
    if (menuIndent >= 0 && indent > menuIndent) continue;
    menuIndent = /AXMenuBar\b/.test(line) ? indent : -1;
    if (menuIndent >= 0 || /\[\d+\]/.test(line)) continue;
    const m = line.match(/(AXStaticText|AXTextArea|AXTextField|AXHeading)[^=]*=\s*"(.*)"/);
    if (m && m[2].replace(/[\u200e\u200f]/g, "").trim()) texts.push(m[2].replace(/[\u200e\u200f]/g, "").slice(0, 80));
    if (texts.length >= 30) break;
  }
  return { ok: true, tier: 2, app: t.name, window_id: t.windowId, elements, texts, total: (r.elements || []).length, app_bundle: t.bundleId };
}

function snapshotFor(bundleId, windowId = 0) {
  const s = windowId ? snapshots.get(`${bundleId}:${windowId}`) : snapshots.get(bundleId);
  return s && Date.now() - s.at < 120_000 ? s : null;
}

// Restores previous frontmost app and pointer position after brief HID lease.
const MODS = new Set(["cmd", "command", "meta", "alt", "option", "opt", "ctrl", "control", "fn"]);
const center = (f) => (f ? { x: Math.round(f.x + f.w / 2), y: Math.round(f.y + f.h / 2) } : null);
const lastLook = new Map();

async function windowFrame(pid, windowId) {
  const r = await axCall("windows", { pid }, 3_000);
  const w = (r.windows || []).find((x) => x.window_id === windowId) || (r.windows || []).find((x) => !x.minimized);
  return w?.frame || null;
}
async function lookPoint(bundleId, pid, windowId, x, y, rx, ry) {
  // Normalized [0..1] window coordinates: 100% immune to Retina/JPEG scaling ambiguity!
  if (rx !== undefined && ry !== undefined && rx !== null && ry !== null) {
    const f = await windowFrame(pid, windowId);
    if (!f) return null;
    const nrx = Math.max(0, Math.min(1, Number(rx)));
    const nry = Math.max(0, Math.min(1, Number(ry)));
    return { x: Math.round(f.x + nrx * f.w), y: Math.round(f.y + nry * f.h), normalized: true };
  }
  const lk = lastLook.get(bundleId);
  const f = lk?.frame || (await windowFrame(pid, windowId));
  if (!f) return null;
  const scale = lk?.w ? lk.w / f.w : 1;
  return { x: Math.round(f.x + Number(x) / scale), y: Math.round(f.y + Number(y) / scale) };
}

// Polite HID Lease wrapper: waits for owner idle, honors Human-Yield (>38px), atomically restores focus + cursor!
// When inside a uiSteps / uiStream batch (`activeBatchRestore`), lazily promotes to a SINGLE shared Polite HID Lease
// (`polite_batch`) so consecutive click/type/scroll actions execute in 1 smooth burst with 0 focus/cursor flicker!
async function runPoliteHid(t, fn, { minIdleS = 1.5, waitMs = 2_500 } = {}) {
  if (await screenLocked()) return { ok: false, locked: true, error: LOCKED_HINT };
  if (activeBatchRestore) {
    if (activeBatchRestore.politeLease && activeBatchRestore.politeLease.targetPid === t.pid) {
      const alive = await checkPoliteLeaseAlive(activeBatchRestore.politeLease);
      if (!alive.ok) return alive;
      const res = await fn({ reusedLease: true, lease: activeBatchRestore.politeLease });
      if (res?.user_interrupted) {
        activeBatchRestore.politeLease.interrupted = true;
        recordUserInterruption();
      }
      return res;
    }
    if (activeBatchRestore.targetPid === t.pid && activeBatchRestore.prevPid) {
      return fn({ reusedLease: true });
    }
    // Lazily acquire ONE Polite HID Lease for the remainder of this uiSteps/uiStream batch!
    const acq = await acquirePoliteHidLease({
      target: t,
      minIdleS,
      waitMs,
      getFrontAndCursor: fastCursorAndFront,
      activatePid: (pid, wid) => axCall("activate", wid ? { pid, window_id: wid } : { pid }, 2_000),
      setFronting: (delta) => { fronting = Math.max(0, fronting + delta); if (delta > 0) briefFrontCount++; },
      isLocked: () => false,
    });
    if (!acq.ok) return acq;
    activeBatchRestore.politeLease = acq.lease;
    const res = await fn({ reusedLease: true, lease: acq.lease });
    if (res?.user_interrupted) {
      acq.lease.interrupted = true;
      recordUserInterruption();
    }
    return res;
  }
  return withPoliteHidLease({
    target: t,
    minIdleS,
    waitMs,
    getFrontAndCursor: fastCursorAndFront,
    activatePid: (pid, wid) => axCall("activate", wid ? { pid, window_id: wid } : { pid }, 2_000),
    setFronting: (delta) => { fronting = Math.max(0, fronting + delta); if (delta > 0) briefFrontCount++; },
    isLocked: () => false,
    fn,
  });
}

// Noise-floor-calibrated <0.5ms SCStream ROI diff probe for empirical opaque-surface verification (100% zero hardcode!).
// Measures 50ms of idle frame shimmer BEFORE firing actionFn so live H.264/HEVC video streams or ticking status clocks
// NEVER falsely trigger `bg_works` when a background SkyLight event was silently ignored by the OS!
async function probeWindowVisualDiff(t, actionFn, { settleMs = 150, minPixels = 40, threshold = 16, minRatio = 0.0025 } = {}) {
  if (!t?.windowId || !(await coreV2Ready())) {
    const res = await actionFn();
    return { res, checked: false, changed: false, diff: null };
  }
  const f = await windowFrame(t.pid, t.windowId).catch(() => null);
  // Crop out top 6% status bar/titlebar so ticking clocks/network icons never pollute visual diff!
  const yOff = f ? Math.min(48, Math.round(f.h * 0.06)) : 0;
  const roi = f ? [0, yOff, Math.max(32, Math.round(f.w)), Math.max(32, Math.round(f.h - yOff))] : [0, 32, 400, 560];
  const base0 = await v2VerifyRoi({ wid: t.windowId, roi, saveBaseline: true, keepStream: true }).catch(() => null);
  let idleChanged = 0, idleMean = 0;
  if (base0?.ok) {
    await sleep(50);
    const idleDiff = await v2VerifyRoi({ wid: t.windowId, roi, saveBaseline: false, minPixels: 1, threshold, keepStream: true }).catch(() => null);
    if (idleDiff?.ok) {
      idleChanged = Number(idleDiff.changed_pixels) || 0;
      idleMean = Number(idleDiff.mean_delta_rgb) || 0;
    }
    // Re-anchor baseline right before firing actionFn
    await v2VerifyRoi({ wid: t.windowId, roi, saveBaseline: true, keepStream: true }).catch(() => null);
  }
  const res = await actionFn();
  if (!base0?.ok) return { res, checked: false, changed: false, diff: null };
  await sleep(settleMs);
  const diff = await v2VerifyRoi({ wid: t.windowId, roi, saveBaseline: false, minPixels, threshold, keepStream: false }).catch(() => null);
  if (!diff?.ok) return { res, checked: false, changed: false, diff: null };
  const total = Math.max(1, Number(diff.total_pixels) || 1);
  const changedPx = Number(diff.changed_pixels) || 0;
  const meanRgb = Number(diff.mean_delta_rgb) || 0;
  const requiredPx = Math.max(minPixels, Math.round(total * minRatio), idleChanged * 3 + 25);
  const requiredMean = Math.max(0.35, idleMean * 2.2);
  const trulyChanged = changedPx >= requiredPx && meanRgb >= requiredMean;
  return {
    res,
    checked: true,
    changed: trulyChanged,
    diff: { ...diff, idle_changed_pixels: idleChanged, idle_mean_delta_rgb: idleMean, required_pixels: requiredPx },
  };
}
// Briefly activates target window for HID operations; guardL7 restores the user's previous app.
async function briefFront(t) {
  if (await screenLocked()) return { ok: false, locked: true, error: LOCKED_HINT };
  const m = await mayTakeFront({ bundle: t.bundleId });
  if (!m.ok) return { ok: false, background_only: true, error: backgroundOnlyError(m.why) };
  fronting++;
  briefFrontCount++;
  await axCall("activate", { pid: t.pid, window_id: t.windowId }, 2_000);
  await new Promise((r) => setTimeout(r, 200));
  if ((await frontApp()).bundle_id !== t.bundleId) {
    try { await execFile("open", ["-b", t.bundleId], { timeout: 5_000 }); } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}
// When called inside uiSteps, `batchRestore` defers restoring prevPid until the end of the batch (so e.g. Finder
// File > New Folder keeps inline rename open for the immediately following `type` step, then restores prevPid cleanly).
let activeBatchRestore = null;
async function withBriefFrontRestore(t, fn) {
  if (await screenLocked()) return { ok: false, locked: true, error: LOCKED_HINT };
  const m = await mayTakeFront({ bundle: t.bundleId });
  if (!m.ok) return { ok: false, background_only: true, error: backgroundOnlyError(m.why) };
  const prev = await fastCursorAndFront();
  const prevPid = prev.front_pid;
  const defer = activeBatchRestore && prevPid && prevPid !== t.pid;
  if (defer && !activeBatchRestore.prevPid) {
    activeBatchRestore.prevPid = prevPid;
    activeBatchRestore.targetPid = t.pid;
    fronting++;
    briefFrontCount++;
    await axCall("activate", { pid: t.pid, window_id: t.windowId }, 2_000);
    await sleep(80);
    return fn();
  }
  fronting++;
  briefFrontCount++;
  try {
    await axCall("activate", { pid: t.pid, window_id: t.windowId }, 2_000);
    await sleep(80);
    const res = await fn();
    await sleep(15);
    return res;
  } finally {
    if (prevPid && prevPid !== t.pid) {
      await axCall("activate", { pid: prevPid }, 2_000).catch(() => {});
    }
    fronting = Math.max(0, fronting - 1);
  }
}

async function axKeys(t, list, times = 1, { hold_ms = 0, allow_polite_hid = true } = {}) {
  const hasMod = list.some((k) => MODS.has(k));
  const n = Math.max(1, Math.min(20, Number(times) || 1));
  const holdMs = Math.max(0, Math.min(5_000, Number(hold_ms) || 0));
  // v2.1: Cmd/Shift/Alt menu shortcuts (Cmd+F, Cmd+A, Cmd+N, Shift+Cmd+N) trigger real AXMenuItem in ~10ms purely in background!
  if (hasMod && holdMs === 0 && await axReady()) {
    let menuHit = null, menuOk = true, menuDisabled = false;
    for (let i = 0; i < n; i++) {
      const sr = await axCall("shortcut", { pid: t.pid, keys: list }, 4_000);
      if (sr?.ok && sr.enabled !== false) { menuHit = sr.menu || list.join("+"); continue; }
      if (sr?.ok && sr.enabled === false) { menuHit = sr.menu || list.join("+"); menuDisabled = true; menuOk = false; break; }
      menuOk = false;
      break;
    }
    if (menuOk && menuHit) return { ok: true, engine: "river-ax", via: `AX menu shortcut (${menuHit}, background)`, menu: menuHit };
    // macOS disabled this menu shortcut ONLY while the app is behind: Polite HID -> HID shortcut -> immediate restore!
    if (menuDisabled && allow_polite_hid !== false) {
      const r = await runPoliteHid(t, async () => axCall("key", { keys: list, times: n, hold_ms: holdMs, route: "hid" }, Math.max(4_000, holdMs + 3_000)));
      if (r?.background_only || r?.locked || r?.owner_active || r?.user_interrupted) return r;
      if (r?.ok) return { ok: true, engine: "river-ax", via: `shortcut (${menuHit}, polite_hid + restored)`, menu: menuHit };
    }
  }
  const doPoliteHidKey = () => runPoliteHid(t, async () => {
    const r = await axCall("key", { pid: t.pid, keys: list, times: n, hold_ms: holdMs, route: "hid" }, Math.max(5_000, holdMs * n + 3_000));
    return r?.ok ? { ok: true, engine: "river-ax", via: "polite_hid key (focus restored)" } : { ...(r || {}), ok: false, error: r?.error || "polite hid key failed" };
  });
  await ensureOpaqueChecked(t);
  const bgProf = getBgInputProfile(t.bundleId);
  const opaque = isOpaqueSurface(t.bundleId);
  if (bgProf === "bg_rejected" && allow_polite_hid !== false) {
    return doPoliteHidKey();
  }
  // On opaque surfaces whose bg capability isn't cached yet, empirically verify background key via SCStream ROI diff!
  if (opaque && bgProf === null && holdMs === 0) {
    const bgFn = () => (!hasMod && axReady())
      ? axCall("key", { pid: t.pid, keys: list, times: n, route: "pid" })
      : (t.windowId ? v2Key({ pid: t.pid, wid: t.windowId, keys: list, times: n }) : axCall("key", { pid: t.pid, keys: list, times: n, route: "pid" }));
    const probe = await probeWindowVisualDiff(t, bgFn, { settleMs: 140 });
    if (probe.res?.ok && (!probe.checked || probe.changed)) {
      if (probe.checked && probe.changed) recordBgInputResult(t.bundleId, { bgChanged: true });
      return { ok: true, via: "key event (background, verified)" };
    }
    if (allow_polite_hid !== false) {
      const hidProbe = await probeWindowVisualDiff(t, doPoliteHidKey, { settleMs: 160 });
      if (hidProbe.res?.ok && hidProbe.checked) recordBgInputResult(t.bundleId, { bgChanged: false, hidChanged: hidProbe.changed });
      return hidProbe.res;
    }
  }
  // Plain keys (Return, Escape, arrows, digits) via pid key event or SkyLight bg_key (pure background, 0 focus steal)
  if (!hasMod && await axReady()) {
    const r = await axCall("key", { pid: t.pid, keys: list, times: n, hold_ms: holdMs, route: "pid" }, Math.max(5_000, holdMs * n + 3_000));
    if (r?.ok) return { ok: true, via: "key event (background)" };
  }
  // RIVER CUA v2: SkyLight per-window bg_key sends both plain keys and non-menu shortcuts (e.g. canvas/Qt/Electron) purely in background!
  if (t.windowId && holdMs === 0 && await coreV2Ready()) {
    const v2 = await v2Key({ pid: t.pid, wid: t.windowId, keys: list, times: n });
    if (v2?.ok) return { ok: true, engine: "river-core-v2", via: "SkyLight bg_key (river-core-v2, background)" };
  }
  if (!hasMod) {
    const r = await axCall("key", { pid: t.pid, keys: list, times: n, hold_ms: holdMs, route: "pid" }, Math.max(5_000, holdMs * n + 3_000));
    return r.ok ? { ok: true, via: "key event (background)" } : { ok: false, error: r.error };
  }
  if (t.windowId && holdMs === 0 && !(await ready())) {
    let bg = true;
    for (let i = 0; i < n && bg; i++) bg = !cuaError(sc(await cua("hotkey", { pid: t.pid, window_id: t.windowId, keys: list }, 5_000)));
    if (bg) return { ok: true, via: "shortcut sent to the window (background)" };
  }
  if (allow_polite_hid === false) {
    return { ok: false, background_only: true, error: "background shortcut unavailable and allow_polite_hid is false" };
  }
  return doPoliteHidKey();
}
async function axScrollElement(s, idx, direction, amount, by) {
  const e = s.els.get(idx);
  if (!e?.frame) return { ok: false, error: `element ${idx} is not in the latest ui_inspect` };
  const vertical = direction === "up" || direction === "down";
  const f = e.frame;
  const bars = [...s.els.values()].filter((b) => b.role === "AXScrollBar" && b.frame && b.settable
    && (vertical ? b.frame.h > b.frame.w : b.frame.w > b.frame.h));
  const near = e.role === "AXScrollBar" ? e : bars
    .filter((b) => (vertical ? b.frame.y < f.y + f.h && b.frame.y + b.frame.h > f.y : b.frame.x < f.x + f.w && b.frame.x + b.frame.w > f.x))
    .sort((a, b) => (vertical ? Math.abs(a.frame.x - (f.x + f.w)) - Math.abs(b.frame.x - (f.x + f.w))
                              : Math.abs(a.frame.y - (f.y + f.h)) - Math.abs(b.frame.y - (f.y + f.h))))[0];
  if (!near) return { ok: false, error: "no scroll bar for that area" };
  const g = await axCall("getnum", { pid: s.pid, i: near.i, gen: s.gen });
  if (!g.ok || g.value < 0) return { ok: false, error: g.error || "cannot read the scroll bar" };
  const step = (by === "page" ? 0.25 : 0.04) * amount * (direction === "up" || direction === "left" ? -1 : 1);
  return axCall("setnum", { pid: s.pid, i: near.i, gen: s.gen, value: Math.min(1, Math.max(0, g.value + step)) });
}

// Shared background pointer clicker (SkyLight river-core-v2 -> empirical opaque-surface detector -> Polite HID Lease)
// Supports hover, modifier-click (cmd/shift/alt/ctrl), long-press (hold_ms), and native Click-Through Occlusion Guard (expected_pid)!
function makeClickAt(t, { right = false, dbl = false, real_mouse = false, allow_polite_hid = true, hover = false, modifiers = [], hold_ms = 0 } = {}) {
  const mods = Array.isArray(modifiers) ? modifiers.map((m) => String(m).trim().toLowerCase()).filter(Boolean) : [];
  const holdMs = Math.max(0, Math.min(5_000, Number(hold_ms) || 0));
  const doPoliteHidClick = async (p, px) => {
    const res = await runPoliteHid(t, async ({ reusedLease, lease } = {}) => {
      const r = await axCall("mouse", {
        x: p.x, y: p.y, button: right ? "right" : "left", clicks: dbl ? 2 : 1,
        modifiers: mods, hover: !!hover, hold_ms: holdMs, expected_pid: t.pid,
        route: "hid", restore: !hover && !reusedLease,
      }, Math.max(6_000, holdMs + 3_000));
      if (lease && r?.ok) lease.lastPosted = { x: p.x, y: p.y };
      if (r?.user_interrupted) recordUserInterruption();
      if (r?.blocked || r?.security_dialog_detected || r?.occluded) {
        return { ...r, ok: false, tier: 2, app_bundle: t.bundleId };
      }
      return r?.ok
        ? { ok: true, tier: 2, via: hover ? "polite_hid hover" : (reusedLease ? "polite_hid batch (single lease)" : "polite_hid (cursor+focus restored)"), app: t.name, clicked_at: px || p, ...(right ? { button: "right" } : {}), ...(dbl ? { double: true } : {}), ...(hover ? { hover: true } : {}), ...(mods.length ? { modifiers: mods } : {}), ...(holdMs > 0 ? { hold_ms: holdMs } : {}), ...(r.user_interrupted ? { user_interrupted: true } : {}), app_bundle: t.bundleId }
        : { ok: false, tier: 2, error: `click: ${r?.error || "hid mouse failed"}`, ...(r?.user_interrupted ? { user_interrupted: true } : {}), app_bundle: t.bundleId };
    });
    return { ...res, tier: 2, app_bundle: t.bundleId };
  };

  return async (p, px = null) => {
    await ensureOpaqueChecked(t);
    const profile = getBgInputProfile(t.bundleId);
    const opaque = isOpaqueSurface(t.bundleId);

    // Hover in pure background via SkyLight bg_move when app accepts background input; Polite HID when opaque/bg_rejected!
    if (hover) {
      if (profile !== "bg_rejected" && !opaque && t.windowId && await coreV2Ready()) {
        const f = await windowFrame(t.pid, t.windowId).catch(() => null);
        if (f) {
          const mv = await coreV2Call("bg_move", { pid: t.pid, window_id: t.windowId, x: p.x - f.x, y: p.y - f.y }, 3_000);
          if (mv?.ok) return { ok: true, tier: 2, engine: "river-core-v2", via: "SkyLight bg_move hover (background)", app: t.name, hover: true, clicked_at: px || p, app_bundle: t.bundleId };
        }
      }
      return allow_polite_hid === false
        ? { ok: false, tier: 2, background_only: true, error: "hover requires polite_hid on this window", app_bundle: t.bundleId }
        : doPoliteHidClick(p, px);
    }

    // 1. Already empirically proven that this bundleId rejects background pointer input -> go straight to Polite HID Lease!
    if (profile === "bg_rejected" && real_mouse !== "bg") {
      if (allow_polite_hid === false) {
        return { ok: false, tier: 2, background_input_rejected: true, error: `${t.name} empirically rejects background SkyLight clicks; enable allow_polite_hid or wait for owner idle`, app_bundle: t.bundleId };
      }
      const r = await doPoliteHidClick(p, px);
      return { ...r, background_input_rejected: true };
    }

    // 2. RIVER CUA v2 primary path: pure-background SkyLight per-window actor click (supports mods & hold_ms, 0 focus steal!)
    if (t.windowId && real_mouse !== "hid" && await coreV2Ready()) {
      // On an opaque surface whose background-input capability isn't cached yet, empirically verify via <0.5ms SCStream ROI diff!
      if (opaque && profile === null) {
        const probe = await probeWindowVisualDiff(t, () => v2Click({
          pid: t.pid, wid: t.windowId, screenX: p.x, screenY: p.y, button: right ? "right" : "left", double: dbl, mods, holdMs,
        }), { settleMs: 150 });
        if (probe.res?.ok && (!probe.checked || probe.changed)) {
          if (probe.checked && probe.changed) recordBgInputResult(t.bundleId, { bgChanged: true });
          return {
            ok: true, tier: 2, engine: "river-core-v2", via: "SkyLight actor (river-core-v2, background, verified)",
            app: t.name, clicked_at: px || p, ...(right ? { button: "right" } : {}), ...(dbl ? { double: true } : {}), ...(mods.length ? { modifiers: mods } : {}), ...(holdMs > 0 ? { hold_ms: holdMs } : {}),
            ...(probe.diff ? { visual_verify: { verified: true, changed_pixels: probe.diff.changed_pixels, ms: probe.diff.ms } } : {}),
            app_bundle: t.bundleId,
          };
        }
        // Background SkyLight click produced 0 visual change on opaque surface -> NEVER lie ok:true!
        if (allow_polite_hid === false) {
          return {
            ok: false, tier: 2, background_input_rejected: true,
            visual_verify: probe.diff ? { verified: false, changed_pixels: probe.diff.changed_pixels, ms: probe.diff.ms } : undefined,
            error: `background SkyLight click produced 0 pixel change in ${t.name} (opaque surface); allow_polite_hid is disabled`,
            app_bundle: t.bundleId,
          };
        }
        // Auto-escalate to Polite HID Lease and empirically verify if HID succeeds (only cache bg_rejected when HID actually changes pixels!)
        const hidProbe = await probeWindowVisualDiff(t, () => doPoliteHidClick(p, px), { settleMs: 160 });
        if (!hidProbe.res?.ok) {
          return { ...hidProbe.res, background_input_rejected: true, app_bundle: t.bundleId };
        }
        if (hidProbe.checked) {
          recordBgInputResult(t.bundleId, { bgChanged: false, hidChanged: hidProbe.changed });
        }
        return {
          ...hidProbe.res,
          via: hidProbe.changed ? "polite_hid (auto-escalated: background rejected, cursor+focus restored)" : hidProbe.res.via,
          background_input_rejected: hidProbe.changed ? true : undefined,
          visual_verify: hidProbe.diff ? { verified: hidProbe.changed, changed_pixels: hidProbe.diff.changed_pixels, ms: hidProbe.diff.ms } : undefined,
        };
      }

      const v2 = await v2Click({ pid: t.pid, wid: t.windowId, screenX: p.x, screenY: p.y, button: right ? "right" : "left", double: dbl, mods, holdMs });
      if (v2?.ok) {
        return {
          ok: true, tier: 2, engine: "river-core-v2", via: "SkyLight actor (river-core-v2, background)",
          app: t.name, clicked_at: px || p, ...(right ? { button: "right" } : {}), ...(dbl ? { double: true } : {}), ...(mods.length ? { modifiers: mods } : {}), ...(holdMs > 0 ? { hold_ms: holdMs } : {}), app_bundle: t.bundleId,
        };
      }
    }
    if (px && !mods.length && holdMs === 0 && t.windowId && !(await ready())) {
      const tool = dbl ? "double_click" : right ? "right_click" : "click";
      const e = cuaError(sc(await cua(tool, { pid: t.pid, window_id: t.windowId, x: Math.round(px.x), y: Math.round(px.y) }, 6_000)));
      if (!e) return { ok: true, tier: 2, via: "click sent to the window (background)", app: t.name, clicked_at: px, ...(right ? { button: "right" } : {}), ...(dbl ? { double: true } : {}), app_bundle: t.bundleId };
    }
    if (allow_polite_hid === false) {
      return { ok: false, tier: 2, background_only: true, error: "background click unavailable and allow_polite_hid is false", app_bundle: t.bundleId };
    }
    return doPoliteHidClick(p, px);
  };
}

// Click one resolved AX, OCR, or VisualIcon element (runs Consequence Gate + Blast-Radius Guard #5!)
async function pressAxElement(t, s, e, { right = false, dbl = false, real_mouse = false, allow_polite_hid = true, hover = false, modifiers = [], hold_ms = 0, explicitIndex = false } = {}) {
  const visCheck = checkVisualTargetSafety(e, { explicitIndex });
  if (!visCheck.ok) return { ...visCheck, tier: 2, app_bundle: t.bundleId };
  const g = await gate({ tool: "ui_click", op: hover ? "hover" : "click", label: e.label || e.title || e.desc || "", role: e.role || "", subrole: e.subrole || "", app: t.name, bundle: t.bundleId });
  if (g) return { ...g, tier: 2, app_bundle: t.bundleId };
  const clickAt = makeClickAt(t, { right, dbl, real_mouse, allow_polite_hid, hover, modifiers, hold_ms });
  const hasMods = Array.isArray(modifiers) && modifiers.length > 0;
  // OCR / VisualIcon elements, hover, modifier-clicks, and long-presses go through coordinate clickAt directly!
  if (e.role === "AXOCRText" || e.role === "AXVisualIcon" || s?.via === "ocr" || dbl || real_mouse || hover || hasMods || (Number(hold_ms) || 0) > 0) {
    const p = center(e.frame);
    if (!p) return { ok: false, tier: 2, error: `element ${e.i} has no position on screen`, app_bundle: t.bundleId };
    return { ...(await clickAt(p)), clicked: e.i, ...(e.label ? { label: e.label } : {}) };
  }
  const pop = !right && e.popup && e.frame;
  if (pop && popByMouse.has(t.bundleId)) {
    const m = await clickAt(center(e.frame));
    if (m.ok) return { ...m, clicked: e.i, opens_list: true };
  }
  const before = pop ? await treeSig(s.pid, s.window_id) : null;
  let r = await axCall("press", { pid: s.pid, i: e.i, gen: s.gen, ...(right ? { action: "AXShowMenu" } : {}) });
  if (r.ok && before) {
    await sleep(350);
    const after = await treeSig(s.pid, s.window_id);
    if (after && after === before) {
      const m = await clickAt(center(e.frame));
      if (m.ok) { popByMouse.add(t.bundleId); return { ...m, clicked: e.i, opens_list: true, note: "Accessibility press did not open the list; clicked with the pointer (remembered for this app). Call ui_inspect to read the list." }; }
      return { ok: true, tier: 2, via: "AX (river-ax)", app: t.name, clicked: e.i, opened: false, note: `the list did not open with an Accessibility press; ${m.error || "the pointer click was not allowed"}`, app_bundle: t.bundleId };
    }
    if (after) return { ok: true, tier: 2, via: "AX (river-ax)", app: t.name, clicked: e.i, opens_list: true, note: "Call ui_inspect to read the list.", app_bundle: t.bundleId };
  }
  // v2.1: SwiftUI/Electron controls (e.g. System Settings rows / AXStaticText / AXGroup) often reject AXPress;
  // automatically fall back to pure-background SkyLight v2Click at element center (0 focus steal, 0 cursor hijack)!
  if (!r.ok && e.frame && (right || await coreV2Ready())) {
    const p = center(e.frame);
    if (p) {
      const m = await clickAt(p);
      if (m.ok) return { ...m, clicked: e.i, ...(e.label ? { label: e.label } : {}) };
    }
  }
  return r.ok ? { ok: true, tier: 2, via: "AX (river-ax)", app: t.name, clicked: e.i, ...(e.label ? { label: e.label } : {}), ...(right ? { button: "right" } : {}), app_bundle: t.bundleId }
              : { ok: false, tier: 2, error: `click: ${r.error}`, app_bundle: t.bundleId };
}

export async function uiClick(args = {}) {
  if (isAndroidTarget(args?.app)) {
    return androidClick(args, { gate });
  }
  if (isWindowsTarget(args?.app)) {
    return windowsClick(args, { gate });
  }
  const { app, title, window_id, element_index, label, name, role, nth, sequence, labels, button, double, hover, modifiers, hold_ms, x, y, rx, ry, real_mouse, allow_polite_hid = true, verify_after, verify_roi, roi_min_pixels, roi_threshold, observe_after } = args;
  if ((Array.isArray(labels) && labels.length) || (Array.isArray(sequence) && sequence.length)) {
    const items = Array.isArray(labels) && labels.length
      ? labels.slice(0, 30).map((lbl) => (typeof lbl === "object" && lbl ? lbl : { label: String(lbl), role }))
      : sequence.slice(0, 30).map((i) => ({ element_index: i }));
    return guardL7(async () => {
      const t = await target(app, { reuse: true, title, window_id });
      if (t.error) return { ok: false, tier: 2, error: t.error };
      let s = snapshotFor(t.bundleId, t.windowId);
      if (!s || (s.via !== "ax" && s.via !== "ocr") || !Array.isArray(s.list)) {
        const tr = await readWindowSurface(t);
        if (tr) s = tr.snap;
      }
      if (!s) return { ok: false, tier: 2, error: `could not inspect ${app}`, app_bundle: t.bundleId };
      const done = [];
      for (const item of items) {
        let e = (s.via === "ax" || s.via === "ocr") ? findInTree(s.list || [...s.els.values()], item, { intent: "click" }) : null;
        if (!e && (s.via === "ax" || s.via === "ocr") && item.element_index === undefined) {
          const tr = await readWindowSurface(t);
          if (tr) { s = tr.snap; e = findInTree(s.list, item, { intent: "click" }); }
        }
        if (!e) {
          return { ok: false, tier: 2, error: `element not found: ${JSON.stringify(item.label ?? item.element_index)}`, clicked: done, failed_at: item.label ?? item.element_index, app_bundle: t.bundleId };
        }
        const r = await pressAxElement(t, s, e, { right: button === "right", dbl: !!double, hover: !!hover, modifiers, hold_ms, real_mouse, allow_polite_hid, explicitIndex: item.element_index !== undefined });
        if (!r.ok) return { ...r, clicked: done, failed_at: item.label ?? item.element_index };
        done.push(item.label ?? e.label ?? e.i);
        if (items.length > 1) await sleep(10);
      }
      const out = { ok: true, tier: 2, via: s.via === "ocr" ? "OCR + click" : "AX (river-ax)", app: t.name, clicked: done, app_bundle: t.bundleId };
      return attachObserveAfter(t, out, { observe_after, settle_ms: 40 });
    }, 50);
  }
  return uiClickOne({ app, title, window_id, element_index, label, name, role, nth, button, double, hover, modifiers, hold_ms, x, y, rx, ry, real_mouse, allow_polite_hid, verify_after, verify_roi, roi_min_pixels, roi_threshold, observe_after });
}

const popByMouse = new Set();
async function treeSig(pid, windowId) {
  const r = await axCall("tree", { pid, window_id: windowId, max: 600 }, 4_000);
  if (!r.ok) return null;
  return (r.elements || []).map((e) => `${e.role}:${e.label || ""}:${e.value || ""}`).join("|");
}

async function uiClickOne({ app, title, window_id, element_index, label, name, role, nth, button, double, hover, modifiers, hold_ms, x, y, rx, ry, real_mouse, allow_polite_hid = true, verify_after, verify_roi, roi_min_pixels, roi_threshold, observe_after } = {}) {
  return guardL7(async () => {
    const t = await target(app, { reuse: !window_id && !title, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const right = button === "right", dbl = !!double;
    const clickAt = makeClickAt(t, { right, dbl, real_mouse, allow_polite_hid, hover: !!hover, modifiers, hold_ms });
    const runVerified = (fn) => withRoiVerify({ wid: t.windowId, pid: t.pid, verify_after, verify_roi, roi_min_pixels, roi_threshold }, fn);
    const hasSemantic = !!(label || name || role);
    const hasNormalized = rx !== undefined && ry !== undefined && rx !== null && ry !== null;
    const hasCoords = hasNormalized || (x !== undefined && y !== undefined);
    if (hasCoords && (element_index === undefined || element_index === null) && !hasSemantic) {
      const g = await gate({ tool: "ui_click", op: hover ? "hover" : "click", label: "", role: "", app: t.name, bundle: t.bundleId });
      if (g) return { ...g, tier: 2, app_bundle: t.bundleId };
      const p = await lookPoint(t.bundleId, t.pid, t.windowId, x, y, rx, ry);
      const pxArg = hasNormalized ? { rx: Number(rx), ry: Number(ry), screen_x: p?.x, screen_y: p?.y } : { x: Number(x), y: Number(y) };
      if (p) return attachObserveAfter(t, await runVerified(() => clickAt(p, pxArg)), { observe_after });
      if (!hasNormalized && t.windowId && await coreV2Ready()) {
        const res = await runVerified(async () => {
          const v2 = await v2Click({ pid: t.pid, wid: t.windowId, x: Number(x), y: Number(y), button: right ? "right" : "left", double: dbl, mods: modifiers, holdMs: hold_ms });
          return v2?.ok
            ? { ok: true, tier: 2, engine: "river-core-v2", via: "SkyLight actor (river-core-v2, background)", app: t.name, clicked_at: { x: Number(x), y: Number(y) }, ...(right ? { button: "right" } : {}), ...(dbl ? { double: true } : {}), app_bundle: t.bundleId }
            : { ok: false, tier: 2, error: v2?.error || "cannot find window position; call ui_look first", app_bundle: t.bundleId };
        });
        return attachObserveAfter(t, res, { observe_after });
      }
      return { ok: false, tier: 2, error: "cannot find the window position; call ui_look first", app_bundle: t.bundleId };
    }
    let s = snapshotFor(t.bundleId, t.windowId);
    // Semantic lookup by label/name/role auto-reads fresh AX or Vision OCR surface without requiring a prior cua_observe!
    if (hasSemantic && (element_index === undefined || element_index === null)) {
      if (!s || (s.via !== "ax" && s.via !== "ocr") || !Array.isArray(s.list)) {
        const tr = await readWindowSurface(t);
        if (tr) s = tr.snap;
      }
      if (s?.via === "ax" || s?.via === "ocr") {
        let e = findInTree(s.list || [...s.els.values()], { label: label ?? name, role, nth }, { intent: "click" });
        if (!e) {
          const tr = await readWindowSurface(t);
          if (tr) { s = tr.snap; e = findInTree(s.list, { label: label ?? name, role, nth }, { intent: "click" }); }
        }
        if (!e) return { ok: false, tier: 2, error: `no element matching ${JSON.stringify({ label: label ?? name, role })} in ${t.name}`, app_bundle: t.bundleId };
        const res = await runVerified(() => pressAxElement(t, s, e, { right, dbl, hover: !!hover, modifiers, hold_ms, real_mouse, allow_polite_hid, explicitIndex: false }));
        return attachObserveAfter(t, res, { observe_after });
      }
    }
    if (!s) return { ok: false, tier: 2, error: `call ui_inspect on ${app} first (or pass label/role directly)` };
    let idx = Number(element_index);
    if (s.via === "ax" || s.via === "ocr") {
      const e = s.els.get(idx);
      if (!e) return { ok: false, tier: 2, error: `element ${idx} is not in the latest ui_inspect of ${app}`, app_bundle: t.bundleId };
      const res = await runVerified(() => pressAxElement(t, s, e, { right, dbl, hover: !!hover, modifiers, hold_ms, real_mouse, allow_polite_hid, explicitIndex: true }));
      return attachObserveAfter(t, res, { observe_after });
    }
    const want0 = s.ids?.get(idx) || {};
    const g = await gate({ tool: "ui_click", op: "click", label: want0.label || "", role: want0.role || "", app: t.name, bundle: t.bundleId });
    if (g) return { ...g, tier: 2, app_bundle: t.bundleId };
    let r = sc(await cua("click", { pid: s.pid, window_id: s.window_id, element_index: idx, snapshot_id: s.snapshot_id }));
    if (/stale/.test(cuaError(r) || "") && s.ids?.has(idx)) {
      const want = s.ids.get(idx);
      const fresh = sc(await cua("get_window_state", { ...s.args, pid: s.pid, window_id: s.window_id }, 12_000));
      const match = (fresh.elements || []).filter((e) => e.role === want.role && (e.label || "") === want.label);
      if (!cuaError(fresh) && match.length === 1) {
        idx = match[0].element_index;
        s.snapshot_id = fresh.snapshot_id;
        s.ids = new Map((fresh.elements || []).filter((e) => e.element_index !== undefined).map((e) => [e.element_index, { role: e.role, label: e.label || "" }]));
        s.at = Date.now();
        r = sc(await cua("click", { pid: s.pid, window_id: s.window_id, element_index: idx, snapshot_id: s.snapshot_id }));
      }
    }
    const err = cuaError(r);
    const out = err ? { ok: false, tier: 2, error: `click: ${err}`, app_bundle: t.bundleId } : { ok: true, tier: 2, app: t.name, clicked: Number(element_index), app_bundle: t.bundleId };
    return attachObserveAfter(t, out, { observe_after });
  }, 60);
}

// Verify AX set/insert actually applied text (macOS WebKit/Chromium/Electron inputs often return AXError.success with empty value)
function axValueApplied(got, want) {
  const w = normText(want);
  if (!w) return true;
  const g = normText(got);
  if (!g) return false;
  const firstLine = w.split(/\r?\n/)[0].trim();
  const probe = firstLine.slice(0, Math.min(20, firstLine.length));
  return probe ? g.includes(probe) : g.length > 0;
}

// Shared semantic typing helper used by uiType and uiSteps
async function executeAxType(t, s, { text = "", element_index, label, name, role, nth, near, near_text, press_enter, keys_before, replace } = {}) {
  const txt = String(text ?? "");
  let targetEl = null;
  let snap = s;
  const hasSemantic = !!(label || name || role || near || near_text);
  if (element_index !== undefined && element_index !== null) {
    if (snap?.via === "ax") targetEl = snap.els.get(Number(element_index)) || null;
  } else if (hasSemantic && await axReady()) {
    if (!snap || snap.via !== "ax" || !Array.isArray(snap.list)) {
      const tr = await readCompactTree(t);
      if (tr) snap = tr.snap;
    }
    if (snap?.via === "ax") {
      targetEl = findInTree(snap.list || [...snap.els.values()], { label: label ?? name, role, nth, near: near ?? near_text }, { intent: "type" });
      if (!targetEl) {
        const tr = await readCompactTree(t);
        if (tr) { snap = tr.snap; targetEl = findInTree(snap.list, { label: label ?? name, role, nth, near: near ?? near_text }, { intent: "type" }); }
      }
      if (!targetEl) return { ok: false, tier: 2, error: `no editable element matching ${JSON.stringify({ label: label ?? name, role, near: near ?? near_text })} in ${t.name}`, app_bundle: t.bundleId };
    }
  }
  // Consequence gate: block secret/password fields & gate Return/Enter
  {
    let field = targetEl || {};
    if (!targetEl && element_index !== undefined && element_index !== null && snap && snap.via !== "ax") {
      field = snap.ids?.get(Number(element_index)) || {};
    } else if (!targetEl && await axReady()) {
      const f = await axCall("focused", { pid: t.pid }, 1_500);
      if (f?.ok) field = { role: f.role, subrole: f.subrole };
    }
    const g = (txt ? await gate({ tool: "ui_type", op: "type", role: field.role || "", subrole: field.subrole || "", app: t.name, bundle: t.bundleId }) : null)
      || (press_enter ? await gate({ tool: "ui_type", op: "key", keys: ["return"], app: t.name, bundle: t.bundleId }) : null);
    if (g) return { ...g, tier: 2, app_bundle: t.bundleId };
  }
  const newline = lineBreakFor(effectsData(), { bundle: t.bundleId, app: t.name });
  if (await axReady() && (targetEl || element_index === undefined || element_index === null || snap?.via === "ax")) {
    let ok = true, why = "", via = "AX (river-ax)";
    for (const key of (Array.isArray(keys_before) ? keys_before : []).slice(0, 10)) {
      const k = await axKeys(t, String(key).toLowerCase().split("+").map((x) => x.trim()).filter(Boolean), 1);
      if (!k.ok) { ok = false; why = k.error; break; }
    }
    if (ok && txt) {
      let r;
      if (targetEl) {
        const isWeb = Array.isArray(snap?.list) && snap.list.some((x) => x.role === "AXWebArea");
        if (replace && !isWeb) {
          r = await axCall("set", { pid: t.pid, i: targetEl.i, gen: snap?.gen, value: txt });
          if (!r?.ok || !axValueApplied(r.value, txt)) {
            await axCall("press", { pid: t.pid, i: targetEl.i, gen: snap?.gen, action: "focus" });
            await axCall("shortcut", { pid: t.pid, keys: ["cmd", "a"] }, 2_000);
            r = await axCall("insert", { pid: t.pid, i: targetEl.i, gen: snap?.gen, value: txt });
            if (!r?.ok || !axValueApplied(r.value, txt)) {
              r = await axCall("insertfocused", { pid: t.pid, value: txt });
            }
            if (!r?.ok || (r.value !== undefined && !axValueApplied(r.value, txt))) {
              await axCall("key", { pid: t.pid, keys: ["cmd", "a"], route: "pid" }).catch(() => {});
              await axCall("key", { pid: t.pid, keys: ["backspace"], route: "pid" }).catch(() => {});
              r = await axCall("text", { pid: t.pid, text: txt, route: "pid", newline }, 20_000);
              if (r?.ok) via = "AX focus + background key events (river-ax)";
            } else if (r?.ok) {
              via = "AX insert fallback (river-ax)";
            }
          }
        } else if (isWeb) {
          // WebKit / Chromium / Electron DOM inputs need AXPress + focus to move DOM focus cleanly between fields,
          // then real background keyboard events so JS oninput/onchange handlers fire 100% reliably with 0 focus steal!
          // Per-PID micro-mutex ensures multiple WebKit windows in the same process NEVER interleave characters mid-sentence!
          r = await withPidKeyLock(t.pid, async () => {
            await axCall("press", { pid: t.pid, i: targetEl.i, gen: snap?.gen, action: "AXPress" }).catch(() => {});
            await axCall("press", { pid: t.pid, i: targetEl.i, gen: snap?.gen, action: "focus" }).catch(() => {});
            if (replace) {
              await axCall("key", { pid: t.pid, keys: ["cmd", "a"], route: "pid" }).catch(() => {});
              await axCall("key", { pid: t.pid, keys: ["backspace"], route: "pid" }).catch(() => {});
            }
            return axCall("text", { pid: t.pid, text: txt, route: "pid", newline }, 20_000);
          });
          if (r?.ok) via = "AXPress + focus + background key events (river-ax, web)";
        } else {
          r = await axCall("insert", { pid: t.pid, i: targetEl.i, gen: snap?.gen, value: txt });
          if (!r?.ok || !axValueApplied(r.value, txt)) {
            r = await axCall("set", { pid: t.pid, i: targetEl.i, gen: snap?.gen, value: (targetEl.value || "") + txt });
            if (r?.ok && axValueApplied(r.value, txt)) via = "AX set fallback (river-ax)";
            else {
              await axCall("press", { pid: t.pid, i: targetEl.i, gen: snap?.gen, action: "focus" });
              r = await axCall("text", { pid: t.pid, text: txt, route: "pid", newline }, 20_000);
              if (r?.ok) via = "AX focus + background key events (river-ax)";
            }
          }
        }
      } else {
        await ensureOpaqueChecked(t);
        const bgProf = getBgInputProfile(t.bundleId);
        const opaque = isOpaqueSurface(t.bundleId) || s?.via === "ocr";
        if (bgProf === "bg_rejected" || (opaque && bgProf === null)) {
          // Opaque/remote surface: empirically test background pid typing first unless already known bg_rejected;
          // escalate cleanly to Polite HID Unicode injection (CGEventKeyboardSetUnicodeString — immune to Telex IME, 0 clipboard clobber!).
          const doPoliteType = () => runPoliteHid(t, async () => {
            if (replace) {
              await axCall("key", { pid: t.pid, keys: ["cmd", "a"], route: "hid" }).catch(() => {});
              await sleep(40);
            }
            const tr = await axCall("text", { pid: t.pid, text: txt, route: "hid", newline }, 20_000);
            if (!tr?.ok) return tr || { ok: false, error: "polite hid text failed" };
            if (press_enter) {
              await sleep(60);
              const kr = await axCall("key", { pid: t.pid, keys: ["return"], route: "hid" });
              if (!kr?.ok) return kr || { ok: false, error: "polite hid return failed" };
            }
            return { ok: true, via: "polite_hid unicode (Telex-safe, cursor+focus restored)", pressed_enter: !!press_enter };
          });
          if (bgProf === "bg_rejected") {
            r = await doPoliteType();
            if (r?.ok) { via = r.via; if (r.pressed_enter) press_enter = false; }
          } else {
            const bgProbe = await probeWindowVisualDiff(t, () => axCall("text", { pid: t.pid, text: txt, route: "pid", newline }, 20_000), { settleMs: 140 });
            if (bgProbe.res?.ok && (!bgProbe.checked || bgProbe.changed)) {
              r = bgProbe.res;
              via = "key events (river-ax, pid, verified)";
              if (bgProbe.checked && bgProbe.changed) recordBgInputResult(t.bundleId, { bgChanged: true });
            } else {
              const hidProbe = await probeWindowVisualDiff(t, doPoliteType, { settleMs: 160 });
              r = hidProbe.res;
              if (r?.ok) {
                via = r.via || "polite_hid unicode (auto-escalated)";
                if (r.pressed_enter) press_enter = false;
                if (hidProbe.checked) recordBgInputResult(t.bundleId, { bgChanged: false, hidChanged: hidProbe.changed });
              }
            }
          }
        } else {
          if (replace) {
            // Only send Cmd+A when the focused element is actually a text input (never on Finder AXList where Cmd+A selects all files!).
            const f = await axCall("focused", { pid: t.pid }, 1_500);
            if (f?.ok && /^(AXTextField|AXTextArea|AXSearchField|AXComboBox|AXWebArea)$/.test(f.role || "")) {
              await axCall("shortcut", { pid: t.pid, keys: ["cmd", "a"] }, 2_000);
            }
          }
          r = await axCall("insertfocused", { pid: t.pid, value: txt });
          // Verify insertfocused actually applied text (e.g. Finder inline rename still opening)
          if (!r?.ok || (r.value !== undefined && !axValueApplied(r.value, txt))) {
            await sleep(120);
            r = await axCall("insertfocused", { pid: t.pid, value: txt });
          }
          // v2.1: When insertfocused fails (e.g. Finder inline rename where AXFocused is AXList),
          // prefer real keycode event (hid if momentarily frontmost in batch, else pid in background!)
          if (!r?.ok || (r.value !== undefined && !axValueApplied(r.value, txt))) {
            const textRoute = (activeBatchRestore && activeBatchRestore.targetPid === t.pid) ? "hid" : "pid";
            r = await axCall("text", { pid: t.pid, text: txt, route: textRoute, newline }, 20_000);
            if (r?.ok) via = `key events (river-ax, ${textRoute})`;
          }
          if (!r?.ok && t.windowId && !/[\r\n]/.test(txt) && await coreV2Ready()) {
            const v2t = await v2Type({ pid: t.pid, wid: t.windowId, text: txt });
            if (v2t?.ok) { r = { ok: true }; via = "SkyLight bg_text (river-core-v2, background)"; }
          }
        }
      }
      if (!r?.ok) {
        if (r?.background_only || r?.owner_active || r?.user_interrupted) return { ...r, tier: 2, app_bundle: t.bundleId };
        ok = false; why = r?.error || "type failed";
      }
    }
    if (ok && press_enter) {
      if (targetEl) {
        // Commit AXTextField edits cleanly on macOS AppKit forms (e.g. Finder Get Info, dialogs, search bars)
        await axCall("press", { pid: t.pid, i: targetEl.i, gen: snap?.gen, action: "AXConfirm" }).catch(() => {});
        await axCall("press", { pid: t.pid, i: targetEl.i, gen: snap?.gen, action: "focus" }).catch(() => {});
      }
      const route = (activeBatchRestore && activeBatchRestore.targetPid === t.pid) ? "hid" : "pid";
      if (route === "hid") await sleep(70);
      const k = await axCall("key", { pid: t.pid, keys: ["return"], route });
      if (!k.ok) { ok = false; why = k.error; }
      else if (route === "hid") await sleep(120);
    }
    if (ok) return { ok: true, tier: 2, via, app: t.name, typed: txt.length, ...(targetEl ? { element_index: targetEl.i } : {}), app_bundle: t.bundleId };
    if (snap?.via === "ax") return { ok: false, tier: 2, error: `type: ${why}`, app_bundle: t.bundleId };
  }
  return null; // caller falls back to cua-driver
}

export async function uiType(args = {}) {
  if (isAndroidTarget(args?.app)) {
    return androidType(args, { gate });
  }
  if (isWindowsTarget(args?.app)) {
    return windowsType(args, { gate });
  }
  const { app, title, window_id, text, element_index, label, name, role, nth, near, near_text, press_enter, keys_before, replace, observe_after } = args;
  return guardL7(async () => {
    const t = await target(app, { reuse: !window_id && !title, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const s = snapshotFor(t.bundleId, t.windowId);
    const hasSemantic = !!(label || name || role || near || near_text);
    if (element_index !== undefined && element_index !== null && !s && !hasSemantic) {
      return { ok: false, tier: 2, error: `call ui_inspect on ${app} first (or pass label/role directly)` };
    }
    const axRes = await executeAxType(t, s, { text, element_index, label, name, role, nth, near, near_text, press_enter, keys_before, replace });
    if (axRes) return attachObserveAfter(t, axRes, { observe_after });
    // Fallback cua-driver
    const notReady = await ready();
    if (notReady) return { ok: false, tier: 2, error: notReady, app_bundle: t.bundleId };
    const a = { pid: t.pid, window_id: t.windowId, text: String(text ?? "") };
    if (element_index !== undefined && element_index !== null && s) {
      Object.assign(a, { element_index: Number(element_index), snapshot_id: s.snapshot_id, window_id: s.window_id });
    }
    const newline = lineBreakFor(effectsData(), { bundle: t.bundleId, app: t.name });
    for (const key of (Array.isArray(keys_before) ? keys_before : []).slice(0, 10)) {
      const kErr = cuaError(sc(await cua("press_key", { pid: t.pid, window_id: t.windowId, key: String(key) })));
      if (kErr) return { ok: false, tier: 2, error: `press_key ${key}: ${kErr}`, app_bundle: t.bundleId };
    }
    const typeLines = async () => {
      const lines = a.text.split(/\r\n|\r|\n/);
      let r = {};
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) { r = sc(await cua("type_text", { ...a, text: lines[i] })); if (cuaError(r)) return r; }
        if (i < lines.length - 1) { const k = sc(await cua("hotkey", { pid: t.pid, window_id: t.windowId, keys: newline })); if (cuaError(k)) return k; }
      }
      return r;
    };
    const r = a.text ? (replace && a.element_index !== undefined
      ? sc(await cua("set_value", { pid: a.pid, window_id: a.window_id, element_index: a.element_index, snapshot_id: a.snapshot_id, value: a.text }))
      : /[\r\n]/.test(a.text) ? await typeLines() : sc(await cua("type_text", a))) : {};
    let err = a.text ? cuaError(r) : null;
    if (!err && press_enter) err = cuaError(sc(await cua("press_key", { pid: t.pid, window_id: t.windowId, key: "return" })));
    const out = err ? { ok: false, tier: 2, error: `type_text: ${err}`, app_bundle: t.bundleId } : { ok: true, tier: 2, app: t.name, typed: a.text.length, effect: r.effect, app_bundle: t.bundleId };
    return attachObserveAfter(t, out, { observe_after });
  }, 60);
}

// Shared menu invoker: native river-ax `menu` (~8ms pure background) -> cua-driver fallback
async function executeMenu(t, path) {
  const items = (Array.isArray(path) ? path : String(path || "").split(/\s*[>›]\s*/)).map((s) => String(s).trim()).filter(Boolean);
  if (!items.length) return { ok: false, tier: 2, error: "path required, e.g. [\"File\", \"New Note\"]", app_bundle: t.bundleId };
  const g = await gate({ tool: "ui_menu", op: "menu", label: items[items.length - 1], path: items.join(" › "), role: "AXMenuItem", app: t.name, bundle: t.bundleId });
  if (g) return { ...g, tier: 2, app_bundle: t.bundleId };
  if (await axReady()) {
    const ar = await axCall("menu", { pid: t.pid, path: items }, 4_000);
    if (ar?.ok) {
      snapshots.delete(t.bundleId);
      return { ok: true, tier: 2, via: "AX menu (river-ax, background)", app: t.name, menu: ar.menu || items.join(" › "), app_bundle: t.bundleId };
    }
    // macOS AppKit keeps some window-dependent menus disabled while inactive (e.g. TextEdit Find, Finder New Folder):
    // briefly activate -> fire the menu item's own shortcut (immune to AppKit's stale cached AXEnabled=false) or force AXPress -> restore!
    if (ar?.disabled) {
      const br = await withBriefFrontRestore(t, async () => {
        if (Array.isArray(ar.shortcut) && ar.shortcut.length) {
          const kr = await axCall("key", { keys: ar.shortcut, times: 1, route: "hid" }, 4_000);
          if (kr?.ok) return { ok: true, menu: ar.menu || items.join(" › ") };
        }
        return axCall("menu", { pid: t.pid, path: items, force: true }, 4_000);
      });
      if (br?.background_only || br?.locked) return { ...br, tier: 2, app_bundle: t.bundleId };
      if (br?.ok) {
        snapshots.delete(t.bundleId);
        return { ok: true, tier: 2, via: "AX menu (river-ax, brief-activate + restored)", app: t.name, menu: br.menu || items.join(" › "), app_bundle: t.bundleId };
      }
      return { ok: false, tier: 2, error: `menu ${items.join(" › ")}: ${br?.error || ar.error}`, app_bundle: t.bundleId };
    }
    if (!ar?.not_found && ar?.error) {
      return { ok: false, tier: 2, error: `menu ${items.join(" › ")}: ${ar.error}`, app_bundle: t.bundleId };
    }
  }
  const notReady = await ready();
  if (notReady) return { ok: false, tier: 2, error: notReady, app_bundle: t.bundleId };
  const r = sc(await cua("invoke_menu", { pid: t.pid, window_id: t.windowId, path: items }));
  const err = cuaError(r);
  snapshots.delete(t.bundleId);
  return err ? { ok: false, tier: 2, error: `invoke_menu ${items.join(" › ")}: ${err}`, app_bundle: t.bundleId } : { ok: true, tier: 2, app: t.name, menu: items.join(" › "), app_bundle: t.bundleId };
}

export async function uiMenu({ app, title, path, observe_after } = {}) {
  if (isWindowsTarget(app)) {
    return windowsMenu({ app, title, path, observe_after }, { gate });
  }
  return guardL7(async () => {
    const t = await target(app, { title });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const res = await executeMenu(t, path);
    return attachObserveAfter(t, res, { observe_after, settle_ms: 140 });
  }, 150);
}

// ── RIVER CUA v2.1 Semantic Multi-Step Pipeline (uiSteps) ─────────────────────
// Runs a sequence of click / type / menu / key / wait_for / scroll / drag / sleep / observe
// in ONE target() + ONE guardL7() + ONE MCP round-trip purely in the background (0 focus steal),
// passing EVERY write step through the owner's consequence gate and returning compact observe_after.
function normalizeStep(raw) {
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s.startsWith("{")) {
      try { raw = JSON.parse(s); } catch { return null; }
    } else return null;
  }
  if (!raw || typeof raw !== "object") return null;
  if (raw.action) return { op: String(raw.action).toLowerCase(), p: raw };
  for (const k of ["click", "type", "menu", "key", "hotkey", "press_key", "wait_for", "wait", "sleep", "scroll", "scroll_until", "drag", "observe", "if_exists"]) {
    if (raw[k] !== undefined) {
      const v = raw[k];
      if (k === "if_exists") return { op: "if_exists", p: raw };
      if (k === "scroll_until") {
        if (typeof v === "string") return { op: "scroll_until", p: { ...raw, text: v, label: v, any_match: true } };
        return { op: "scroll_until", p: { ...raw, ...(v && typeof v === "object" ? v : {}) } };
      }
      if (k === "click") {
        if (typeof v === "string") return { op: "click", p: { ...raw, label: v } };
        if (typeof v === "number") return { op: "click", p: { ...raw, element_index: v } };
        if (Array.isArray(v)) return { op: "click", p: { ...raw, labels: v } };
        return { op: "click", p: { ...raw, ...(v && typeof v === "object" ? v : {}) } };
      }
      if (k === "type") {
        if (typeof v === "string") return { op: "type", p: { ...raw, text: v } };
        return { op: "type", p: { ...raw, ...(v && typeof v === "object" ? v : {}) } };
      }
      if (k === "menu") return { op: "menu", p: { ...raw, path: v } };
      if (k === "key" || k === "hotkey" || k === "press_key") {
        if (typeof v === "string" || Array.isArray(v)) return { op: "key", p: { ...raw, keys: v } };
        return { op: "key", p: { ...raw, ...(v && typeof v === "object" ? v : {}) } };
      }
      if (k === "wait_for") {
        if (typeof v === "string") return { op: "wait_for", p: { ...raw, label: v, text: v, any_match: true } };
        return { op: "wait_for", p: { ...raw, ...(v && typeof v === "object" ? v : {}) } };
      }
      if (k === "sleep" || k === "wait") {
        const ms = typeof v === "number" ? v : Number(v?.ms ?? raw.ms ?? raw.wait_ms ?? 200);
        return { op: "sleep", p: { ms } };
      }
      if (k === "scroll" || k === "drag") return { op: k, p: { ...raw, ...(v && typeof v === "object" ? v : {}) } };
      if (k === "observe") return { op: "observe", p: typeof v === "object" && v ? v : {} };
    }
  }
  if (raw.wait_ms !== undefined) return { op: "sleep", p: { ms: Number(raw.wait_ms) } };
  return null;
}

export async function uiSteps(args = {}) {
  if (isAndroidTarget(args?.app)) {
    return androidSteps(args, { gate });
  }
  if (isWindowsTarget(args?.app)) {
    return windowsSteps(args, { gate });
  }
  const { app, title, window_id, steps = [], observe_after = true, stop_on_error = true, delay_ms = 0 } = args;
  if (!Array.isArray(steps) || !steps.length) {
    return { ok: false, tier: 2, error: "steps array is required and must be non-empty" };
  }
  return guardL7(async () => {
    const t = await target(app, { reuse: false, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    await ensureOpaqueChecked(t);
    const t0 = Date.now();
    let snap = snapshotFor(t.bundleId, t.windowId);
    let dirty = false;
    let lastOp = "";
    const results = [];
    const ensureSnap = async (force = false) => {
      if (!force && !dirty && (snap?.via === "ax" || snap?.via === "ocr") && Array.isArray(snap.list)) return snap;
      const tr = await readWindowSurface(t);
      if (tr) { snap = tr.snap; dirty = false; return snap; }
      return snap;
    };
    const findWithRetry = async (spec, intent) => {
      let s = await ensureSnap(false);
      if (s?.via !== "ax" && s?.via !== "ocr") return { s, e: null };
      let e = findInTree(s.list || [...s.els.values()], spec, { intent });
      if (!e) {
        s = await ensureSnap(true);
        if (s?.via === "ax" || s?.via === "ocr") e = findInTree(s.list, spec, { intent });
      }
      if (!e && ["click", "menu", "key", "scroll"].includes(lastOp)) {
        await sleep(180);
        s = await ensureSnap(true);
        if (s?.via === "ax" || s?.via === "ocr") e = findInTree(s.list, spec, { intent });
      }
      return { s, e };
    };

    const list = steps.slice(0, 40);
    const batchRestore = { prevPid: null, targetPid: null };
    const prevBatch = activeBatchRestore;
    activeBatchRestore = batchRestore;
    try {
    for (let idx = 0; idx < list.length; idx++) {
      const norm = normalizeStep(list[idx]);
      if (!norm) {
        const fail = { step: idx, ok: false, error: `unrecognized step format: ${JSON.stringify(list[idx]).slice(0, 120)}` };
        results.push(fail);
        if (stop_on_error) {
          const out = { ok: false, tier: 2, app: t.name, failed_step: idx, error: fail.error, results, ms: Date.now() - t0, app_bundle: t.bundleId };
          return attachObserveAfter(t, out, { observe_after, settle_ms: 40 });
        }
        continue;
      }
      const { op, p } = norm;
      let res = { ok: false, error: `unsupported step op: ${op}` };

      if (op === "click") {
        if (Array.isArray(p.labels) && p.labels.length) {
          let s = await ensureSnap(false);
          const clicked = [];
          let subErr = null;
          for (const rawLbl of p.labels.slice(0, 30)) {
            const item = typeof rawLbl === "object" && rawLbl ? rawLbl : { label: String(rawLbl), role: p.role };
            let e = s?.via === "ax" ? findInTree(s.list || [...s.els.values()], item, { intent: "click" }) : null;
            if (!e) {
              s = await ensureSnap(true);
              if (s?.via === "ax") e = findInTree(s.list, item, { intent: "click" });
            }
            if (!e) { subErr = { ok: false, error: `label not found: ${item.label}` }; break; }
            const r = await pressAxElement(t, s, e, { right: p.button === "right", dbl: !!p.double, real_mouse: p.real_mouse });
            if (!r.ok) { subErr = r; break; }
            clicked.push(item.label ?? e.label ?? e.i);
            await sleep(10);
          }
          res = subErr ? { ...subErr, clicked } : { ok: true, clicked };
          dirty = true;
        } else if (((p.rx !== undefined && p.ry !== undefined) || (p.x !== undefined && p.y !== undefined)) && p.element_index === undefined && !p.label && !p.name && !p.role) {
          const g = await gate({ tool: "ui_click", op: p.hover ? "hover" : "click", label: "", role: "", app: t.name, bundle: t.bundleId });
          if (g) res = g;
          else {
            const clickAt = makeClickAt(t, { right: p.button === "right", dbl: !!p.double, hover: !!p.hover, modifiers: p.modifiers, hold_ms: p.hold_ms, real_mouse: p.real_mouse, allow_polite_hid: p.allow_polite_hid !== false });
            const pt = await lookPoint(t.bundleId, t.pid, t.windowId, p.x, p.y, p.rx, p.ry);
            const pxArg = (p.rx !== undefined && p.ry !== undefined) ? { rx: Number(p.rx), ry: Number(p.ry) } : { x: Number(p.x), y: Number(p.y) };
            res = pt ? await clickAt(pt, pxArg) : { ok: false, error: "cannot resolve window coordinates" };
          }
          dirty = true;
        } else {
          const { s, e } = await findWithRetry({ element_index: p.element_index ?? p.i, label: p.label ?? p.name ?? p.title, role: p.role, nth: p.nth, near: p.near ?? p.near_text }, "click");
          if (!e) res = { ok: false, error: `element not found: ${JSON.stringify({ element_index: p.element_index, label: p.label ?? p.name, role: p.role, near: p.near ?? p.near_text })}` };
          else res = await pressAxElement(t, s, e, { right: p.button === "right", dbl: !!p.double, hover: !!p.hover, modifiers: p.modifiers, hold_ms: p.hold_ms, real_mouse: p.real_mouse, allow_polite_hid: p.allow_polite_hid !== false, explicitIndex: (p.element_index ?? p.i) !== undefined });
          dirty = true;
        }
      } else if (op === "type") {
        const hasTarget = p.element_index !== undefined || p.i !== undefined || p.label || p.name || p.role || p.near || p.near_text;
        let s = snap;
        if (hasTarget) {
          const { s: fs, e } = await findWithRetry({ element_index: p.element_index ?? p.i, label: p.label ?? p.name ?? p.title, role: p.role, nth: p.nth, near: p.near ?? p.near_text }, "type");
          s = fs;
          if (!e) {
            res = { ok: false, error: `editable element not found: ${JSON.stringify({ element_index: p.element_index, label: p.label ?? p.name, role: p.role })}` };
          } else {
            res = (await executeAxType(t, s, { ...p, element_index: e.i })) || { ok: false, error: "type failed" };
          }
        } else {
          res = (await executeAxType(t, s, p)) || { ok: false, error: "type failed" };
        }
        dirty = true;
      } else if (op === "menu") {
        res = await executeMenu(t, p.path);
        dirty = true;
        snap = null;
      } else if (op === "key") {
        const klist = (Array.isArray(p.keys) ? p.keys : String(p.keys || "").split("+")).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
        if (!klist.length) res = { ok: false, error: "keys required" };
        else {
          const g = await gate({ tool: "ui_key", op: "key", keys: klist, app: t.name, bundle: t.bundleId });
          if (g) res = g;
          else res = await axKeys(t, klist, Math.max(1, Math.min(20, Number(p.times) || 1)), { hold_ms: p.hold_ms, allow_polite_hid: p.allow_polite_hid !== false });
        }
        dirty = true;
      } else if (op === "wait_for") {
        const timeoutMs = Math.min(Math.max(Number(p.timeout_ms) || 3_000, 100), 10_000);
        const wantGone = !!p.gone;
        const wantText = p.text ? normText(p.text) : "";
        const hasElQuery = !!(p.label || p.name || p.role);
        const startWait = Date.now();
        let met = false;
        while (Date.now() - startWait <= timeoutMs) {
          const s = await ensureSnap(true);
          let matched = false;
          if (s?.via === "ax" || s?.via === "ocr") {
            const elHit = hasElQuery ? !!findInTree(s.list, { label: p.label ?? p.name, role: p.role, nth: p.nth }) : false;
            const hay = wantText ? normText(`${(s.texts || []).join("\n")}\n${(s.list || []).map((e) => `${e.label || ""} ${e.value || ""}`).join("\n")}`) : "";
            const txtHit = wantText ? hay.includes(wantText) : false;
            if (p.any_match) matched = elHit || txtHit;
            else if (hasElQuery && wantText) matched = elHit && txtHit;
            else if (hasElQuery) matched = elHit;
            else if (wantText) matched = txtHit;
          }
          if (wantGone ? !matched : matched) { met = true; break; }
          await sleep(s?.via === "ocr" ? 120 : 25);
        }
        res = met
          ? { ok: true, waited_ms: Date.now() - startWait }
          : { ok: false, error: `wait_for timed out after ${timeoutMs}ms (${JSON.stringify({ label: p.label ?? p.name, text: p.text, role: p.role, gone: wantGone })})` };
      } else if (op === "sleep") {
        const ms = Math.min(Math.max(Number(p.ms) || 100, 0), 2_000);
        await sleep(ms);
        res = { ok: true, slept_ms: ms };
      } else if (op === "scroll") {
        const dir = String(p.direction || "down");
        const amount = Math.max(1, Math.min(50, Number(p.amount) || 5));
        const by = p.by === "page" ? "page" : "line";
        if (p.element_index !== undefined || p.label || p.role) {
          const { s, e } = await findWithRetry({ element_index: p.element_index, label: p.label ?? p.name, role: p.role }, "any");
          res = e ? await axScrollElement(s, e.i, dir, amount, by) : { ok: false, error: "scroll element not found" };
        } else {
          const lines = amount * (by === "page" ? 10 : 1);
          const scrollOpts = { pixels: p.pixels, rx: p.rx, ry: p.ry, steps: p.steps, duration_ms: p.duration_ms };
          const usePolite = (getBgInputProfile(t.bundleId) === "bg_rejected" || (isOpaqueSurface(t.bundleId) && batchRestore.politeLease)) && p.allow_polite_hid !== false;
          const prefWay = usePolite ? "polite_hid_wheel" : "bg";
          if (prefWay === "bg" && isOpaqueSurface(t.bundleId) && p.allow_polite_hid !== false) {
            const vr = await scrollVerified(t, dir, lines, ["bg", "polite_hid_wheel"], scrollOpts);
            res = vr.ok ? { ok: true, scrolled: `${dir} ${amount} ${by}`, via: WAY_LABEL[vr.way] } : { ...vr, ok: false, error: vr.error || `scroll did not move (${(vr.tried || []).join("; ")})` };
          } else {
            const r = await SCROLL_WAYS[prefWay](t, dir, lines, scrollOpts);
            res = r.error ? { ...r, ok: false, error: r.error } : { ok: true, scrolled: `${dir} ${amount} ${by}`, via: WAY_LABEL[prefWay] };
          }
        }
        dirty = true;
      } else if (op === "scroll_until") {
        // Native zero-LLM-roundtrip scroll loop: supports both AX trees AND opaque Vision OCR surfaces!
        // Uses background SkyLight bgwheel first; automatically escalates to Polite HID smooth trackpad wheel if opaque surface doesn't move!
        const dir = String(p.direction || "down");
        const amount = Math.max(1, Math.min(30, Number(p.amount) || 14));
        const maxScrolls = Math.max(1, Math.min(30, Number(p.max_scrolls) || 12));
        const wantText = p.text ? normText(p.text) : "";
        const hasElQuery = !!(p.label || p.name || p.role);
        const winFrame = await windowFrame(t.pid, t.windowId).catch(() => null);
        const isVisible = (el) => {
          if (!el?.frame || !winFrame) return true;
          const cy = el.frame.y + el.frame.h / 2;
          const margin = Math.min(80, Math.round(winFrame.h * 0.12));
          return cy >= winFrame.y + 30 && cy <= winFrame.y + winFrame.h - margin && el.frame.w > 0 && el.frame.h > 0;
        };
        const checkVisible = (s) => {
          if (s?.via !== "ax" && s?.via !== "ocr") return false;
          const els = s.list || [];
          const elHit = hasElQuery ? findInTree(els, { label: p.label ?? p.name, role: p.role, nth: p.nth }) : null;
          const elOk = !!(elHit && (s.via === "ocr" || isVisible(elHit)));
          let txtOk = false;
          if (wantText) {
            const visEl = els.find((e) => (s.via === "ocr" || isVisible(e)) && normText(`${e.label || ""} ${e.value || ""}`).includes(wantText));
            txtOk = !!visEl;
          }
          if (p.any_match) return elOk || txtOk;
          if (hasElQuery && wantText) return elOk && txtOk;
          return hasElQuery ? elOk : txtOk;
        };
        const snapSig = (s) => (s?.texts || []).slice(0, 40).join("|");
        let scrollsDone = 0;
        let found = false;
        let scrollMode = (getBgInputProfile(t.bundleId) === "bg_rejected" && p.allow_polite_hid !== false) ? "polite_hid_wheel" : "bg";
        let s = await ensureSnap(true);
        if (checkVisible(s)) found = true;
        let deferErr = null;
        while (!found && scrollsDone < maxScrolls) {
          const prevSig = snapSig(s);
          const sr = await SCROLL_WAYS[scrollMode](t, dir, amount);
          if (sr?.owner_active || sr?.user_interrupted || sr?.polite_hid_deferred) {
            deferErr = sr;
            break;
          }
          if (sr?.error && scrollMode === "bg") {
            await SCROLL_WAYS.keys(t, dir, amount).catch(() => {});
          }
          scrollsDone++;
          await sleep(s?.via === "ocr" ? 180 : 45);
          s = await ensureSnap(true);
          if (checkVisible(s)) { found = true; break; }
          // Empirical escalation: on opaque OCR surface, if bg scroll produced zero text change, escalate to smooth trackpad Polite HID wheel!
          if (scrollMode === "bg" && s?.via === "ocr" && snapSig(s) === prevSig && p.allow_polite_hid !== false) {
            scrollMode = "polite_hid_wheel";
          }
        }
        res = deferErr
          ? { ...deferErr, ok: false, scrolls: scrollsDone }
          : found
            ? { ok: true, scrolls: scrollsDone, via: WAY_LABEL[scrollMode] }
            : { ok: false, error: `scroll_until did not reveal ${JSON.stringify({ text: p.text, label: p.label ?? p.name })} after ${scrollsDone} scrolls` };
        dirty = false;
      } else if (op === "drag") {
        const g = await gate({ tool: "ui_drag", op: "drag", label: "", role: "", app: t.name, bundle: t.bundleId });
        if (g) res = g;
        else if (Array.isArray(p.from) && Array.isArray(p.to) && t.windowId && await coreV2Ready()) {
          const r = await v2Drag({ pid: t.pid, wid: t.windowId, x1: Number(p.from[0]), y1: Number(p.from[1]), x2: Number(p.to[0]), y2: Number(p.to[1]), durationMs: Number(p.duration_ms) || 200 });
          res = r?.ok ? { ok: true, events: r.events, exec_ms: r.exec_ms } : { ok: false, error: r?.error || "drag failed" };
        } else {
          res = { ok: false, error: "drag step requires from:[x,y] and to:[x,y]" };
        }
        dirty = true;
      } else if (op === "observe") {
        if (["click", "type", "key", "menu", "scroll"].includes(lastOp)) await sleep(40);
        const tr = await readWindowSurface(t, { max_elements: p.max_elements || 250, query: p.query || "", limit: 120, ocr: !!p.ocr });
        if (tr) { snap = tr.snap; dirty = false; res = { ok: true, via: tr.snap.via, total: tr.compact.total, texts: tr.compact.texts.slice(0, 35) }; }
        else res = { ok: false, error: "observe failed" };
      } else if (op === "if_exists") {
        const s = await ensureSnap(false);
        const cond = p.if_exists && typeof p.if_exists === "object" ? p.if_exists : { label: String(p.if_exists || "") };
        const hit = (s?.via === "ax" || s?.via === "ocr") && !!findInTree(s.list || [...s.els.values()], cond);
        if (hit && Array.isArray(p.then) && p.then.length) {
          list.splice(idx + 1, 0, ...p.then.slice(0, 10));
        }
        res = { ok: true, matched: hit };
      }

      if (res?.needs_owner || res?.blocked) {
        return { ...res, step_index: idx, completed_steps: results, app: t.name, app_bundle: t.bundleId };
      }
      const entry = {
        step: idx,
        op,
        ok: !!res?.ok,
        ...(res?.clicked !== undefined ? { clicked: res.clicked } : {}),
        ...(res?.label ? { label: res.label } : {}),
        ...(res?.typed !== undefined ? { typed: res.typed } : {}),
        ...(res?.menu ? { menu: res.menu } : {}),
        ...(res?.via ? { via: res.via } : {}),
        ...(res?.waited_ms !== undefined ? { waited_ms: res.waited_ms } : {}),
        ...(res?.scrolls !== undefined ? { scrolls: res.scrolls } : {}),
        ...(res?.texts ? { texts: res.texts } : {}),
        ...(res?.ok ? {} : { error: res?.error || "step failed" }),
      };
      results.push(entry);
      lastOp = op;
      if (!entry.ok && stop_on_error) {
        const out = { ok: false, tier: 2, app: t.name, window_id: t.windowId, failed_step: idx, error: entry.error, results, ms: Date.now() - t0, app_bundle: t.bundleId };
        return attachObserveAfter(t, out, { observe_after, settle_ms: 40 });
      }
      if (delay_ms > 0 && idx < list.length - 1) await sleep(Math.min(Number(delay_ms), 1_000));
    }
    } finally {
      activeBatchRestore = prevBatch;
      if (batchRestore.politeLease) {
        await releasePoliteHidLease(batchRestore.politeLease, {
          restoreCursorFn: (pt) => axCall("move", { x: pt.x, y: pt.y }, 1_500),
        });
      }
      if (batchRestore.prevPid) {
        await sleep(15);
        await axCall("activate", { pid: batchRestore.prevPid }, 2_000).catch(() => {});
        fronting = Math.max(0, fronting - 1);
      }
    }

    const out = {
      ok: results.every((r) => r.ok),
      tier: 2,
      engine: "river-cua-v2",
      app: t.name,
      window_id: t.windowId,
      steps_completed: results.filter((r) => r.ok).length,
      steps_total: results.length,
      results,
      ms: Date.now() - t0,
      app_bundle: t.bundleId,
    };
    const settle = (lastOp === "wait_for" || lastOp === "observe") ? 0 : 45;
    return attachObserveAfter(t, out, { observe_after: observe_after !== false, settle_ms: settle });
  }, 60);
}

const SIG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "looks");
try { mkdirSync(SIG_DIR, { recursive: true }); } catch {}
const scrollWay = new Map();
const WAY_LABEL = {
  cua: `${agentTitle()}'s own mouse (background)`,
  bg: `${agentTitle()}'s own wheel (background, works in Electron/Chromium too)`,
  keys: "Page Down / Page Up keys",
  polite_hid_wheel: "smooth trackpad wheel (polite_hid, pixel-unit + Human-Yield + cursor/focus restored)",
};
async function windowSig(t) {
  const png = join(SIG_DIR, `sig-${t.pid}.png`), bmp = join(SIG_DIR, `sig-${t.pid}.bmp`);
  let captured = false;
  if (t.windowId && await coreV2Ready()) {
    const cap = await v2WindowCapture({ wid: t.windowId, path: png, scale: 1.0, maxDim: 480 }).catch(() => null);
    if (cap?.ok) captured = true;
  }
  if (!captured) {
    if (cuaError(sc(await cua("get_window_state", { pid: t.pid, window_id: t.windowId, max_elements: 1, screenshot_out_file: png }, 10_000)))) return null;
  }
  try {
    await execFile("sips", ["-s", "format", "bmp", "-z", "48", "64", png, "--out", bmp], { timeout: 5_000 });
    const b = await readFile(bmp), off = b.readUInt32LE(10), w = b.readInt32LE(18), h = Math.abs(b.readInt32LE(22)), bpp = b.readUInt16LE(28) / 8;
    const row = Math.ceil((w * bpp) / 4) * 4, out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = off + y * row + x * bpp; out[y * w + x] = 0.114 * b[p] + 0.587 * b[p + 1] + 0.299 * b[p + 2]; }
    return out;
  } catch { return null; }
}
const sigDiff = (a, b) => {
  if (!a || !b || a.length !== b.length) return null;
  let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return (s / a.length / 255) * 100;
};
const MOVED_PCT = 0.8;
async function wheelPoint(t, rx = 0.5, ry = 0.56) {
  const f = await windowFrame(t.pid, t.windowId);
  if (!f) return null;
  const nrx = Math.max(0.05, Math.min(0.95, Number(rx ?? 0.5)));
  const nry = Math.max(0.12, Math.min(0.92, Number(ry ?? 0.56)));
  return { x: Math.round(f.x + f.w * nrx), y: Math.round(f.y + Math.min(f.h * nry, Math.max(60, f.h - 70))) };
}
const SCROLL_WAYS = {
  // External cua-driver scroll fallback (background wheel event).
  cua: async (t, dir, lines) => {
    const e = cuaError(sc(await cua("scroll", { pid: t.pid, window_id: t.windowId, direction: dir, amount: lines, by: "line" })));
    return e ? { error: e } : {};
  },
  // Native SkyLight background scroll via river-ax bgwheel (0 focus steal, 0 cursor movement).
  bg: async (t, dir, lines, opts = {}) => {
    if (!(await axReady())) return { error: "needs Accessibility permission" };
    const p = await wheelPoint(t, opts.rx, opts.ry);
    if (!p || !t.windowId) return { error: "cannot find the window position" };
    const r = await axCall("bgwheel", { pid: t.pid, window_id: t.windowId, x: p.x, y: p.y, lines: dir === "up" ? -lines : lines }, 4_000);
    return r.ok ? {} : { error: r.error || "background wheel failed" };
  },
  keys: async (t, dir, lines) => {
    if (!(await axReady())) return { error: "needs Accessibility permission" };
    const r = await axCall("key", { pid: t.pid, keys: [dir === "up" ? "pageup" : "pagedown"], times: Math.max(1, Math.round(lines / 8)), route: "pid" });
    return r.ok ? {} : { error: r.error };
  },
  // RIVER CUA 4.3: Universal Polite HID smooth pixel-unit trackpad scroll (continuous + began/changed/ended phase + Human-Yield >38px + atomic snap-back).
  // Automatically used when pure background scroll methods produce 0 visual change (e.g. opaque Continuity / remote / Metal views)!
  polite_hid_wheel: async (t, dir, lines, opts = {}) => {
    if (!(await axReady())) return { error: "needs Accessibility permission" };
    const p = await wheelPoint(t, opts.rx, opts.ry);
    if (!p) return { error: "cannot find the window position" };
    const pxMag = opts.pixels
      ? Math.max(80, Math.min(1400, Math.abs(Math.round(Number(opts.pixels)))))
      : Math.max(280, Math.min(1100, Math.round(Number(lines || 6) * 56)));
    const dy = dir === "up" ? pxMag : (dir === "down" ? -pxMag : 0);
    const dx = dir === "left" ? pxMag : (dir === "right" ? -pxMag : 0);
    const steps = Math.max(4, Math.min(36, Number(opts.steps) || 12));
    const duration_ms = Math.max(80, Math.min(1200, Number(opts.duration_ms) || 230));
    const r = await runPoliteHid(t, async ({ reusedLease, lease } = {}) => {
      const res = await axCall("scroll", {
        pid: t.pid, window_id: 0, x: p.x, y: p.y, dy, dx, expected_pid: t.pid,
        smooth: true, steps, duration_ms, route: "hid", restore: !reusedLease,
      }, Math.max(5_000, duration_ms + 3_000));
      if (lease && res?.ok) lease.lastPosted = { x: p.x, y: p.y };
      return res;
    });
    if (!r?.ok) return { ...r, error: r?.error || "polite hid smooth scroll failed" };
    return {};
  },
};
async function scrollVerified(t, dir, lines, ways = ["bg", "cua", "keys", "polite_hid_wheel"], opts = {}) {
  const pref = scrollWay.get(t.bundleId) || (getBgInputProfile(t.bundleId) === "bg_rejected" ? "polite_hid_wheel" : null);
  const order = [...new Set([pref, ...ways].filter((w) => w && ways.includes(w)))];
  const tried = [];
  let before = await windowSig(t);
  for (const way of order) {
    const r = await SCROLL_WAYS[way](t, dir, lines, opts);
    if (r.owner_active || r.polite_hid_deferred || r.user_interrupted) {
      return { ok: false, ...r, tried };
    }
    if (r.error) { tried.push(`${way}: ${r.error}`); continue; }
    await sleep(way === "polite_hid_wheel" ? 280 : 300);
    const after = await windowSig(t), d = sigDiff(before, after);
    if (d === null) { scrollWay.set(t.bundleId, way); return { ok: true, way, verified: false, tried }; }
    if (d >= MOVED_PCT) {
      scrollWay.set(t.bundleId, way);
      if (way === "polite_hid_wheel" && tried.length > 0) recordBgInputResult(t.bundleId, { bgChanged: false, hidChanged: true });
      return { ok: true, way, verified: true, change_pct: +d.toFixed(1), tried };
    }
    tried.push(`${way}: sent, but nothing on screen moved`);
    before = after;
  }
  return { ok: false, tried };
}

export async function uiScroll(args = {}) {
  if (isAndroidTarget(args?.app)) {
    return androidScroll(args);
  }
  if (isWindowsTarget(args?.app)) {
    return windowsScroll(args);
  }
  const { app, title, window_id, direction = "down", amount = 6, by = "line", pixels, rx, ry, steps, duration_ms, element_index, allow_polite_hid = true, observe_after } = args;
  return guardL7(async () => {
    const t = await target(app, { reuse: !window_id && !title, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    await ensureOpaqueChecked(t);
    const scrollOpts = { pixels, rx, ry, steps, duration_ms };
    const a = { pid: t.pid, window_id: t.windowId, direction: String(direction), amount: Math.max(1, Math.min(50, Number(amount) || 6)), by: by === "page" ? "page" : "line" };
    if (element_index !== undefined && element_index !== null) {
      const s = snapshotFor(t.bundleId, t.windowId);
      if (!s) return { ok: false, tier: 2, error: `call ui_inspect on ${app} first; element numbers come from its latest snapshot`, app_bundle: t.bundleId };
      if (s.via === "ax") {
        const r = await axScrollElement(s, Number(element_index), a.direction, a.amount, a.by);
        if (r.ok) return attachObserveAfter(t, { ok: true, tier: 2, via: "AX scroll bar", app: t.name, scrolled: `${a.direction} ${a.amount} ${a.by}`, app_bundle: t.bundleId }, { observe_after });
      } else if (s.via !== "ocr") Object.assign(a, { element_index: Number(element_index), snapshot_id: s.snapshot_id, window_id: s.window_id });
    }
    const lines = a.amount * (a.by === "page" ? 10 : 1);
    if (a.direction !== "up" && a.direction !== "down") {
      if ((getBgInputProfile(t.bundleId) === "bg_rejected" || isOpaqueSurface(t.bundleId)) && allow_polite_hid !== false) {
        const pr = await SCROLL_WAYS.polite_hid_wheel(t, a.direction, lines, scrollOpts);
        const out = pr.error ? { ...pr, ok: false, tier: 2, error: `scroll: ${pr.error}`, app_bundle: t.bundleId } : { ok: true, tier: 2, app: t.name, via: WAY_LABEL.polite_hid_wheel, scrolled: `${a.direction} ${a.amount} ${a.by}`, app_bundle: t.bundleId };
        return attachObserveAfter(t, out, { observe_after });
      }
      const err = cuaError(sc(await cua("scroll", a)));
      const out = err ? { ok: false, tier: 2, error: `scroll: ${err}`, app_bundle: t.bundleId } : { ok: true, tier: 2, app: t.name, scrolled: `${a.direction} ${a.amount} ${a.by}`, app_bundle: t.bundleId };
      return attachObserveAfter(t, out, { observe_after });
    }
    const ways = allow_polite_hid === false ? ["bg", "cua", "keys"] : ["bg", "cua", "keys", "polite_hid_wheel"];
    const r = await scrollVerified(t, a.direction, lines, ways, scrollOpts);
    if (r.ok) return attachObserveAfter(t, { ok: true, tier: 2, app: t.name, via: WAY_LABEL[r.way], verified: r.verified, scrolled: `${a.direction} ${a.amount} ${a.by}`,
                       ...(r.tried.length ? { tried_first: r.tried } : {}), app_bundle: t.bundleId }, { observe_after });
    if (r.owner_active || r.polite_hid_deferred || r.user_interrupted) {
      return { ...r, ok: false, tier: 2, app_bundle: t.bundleId };
    }
    return { ok: false, tier: 2, app_bundle: t.bundleId, tried: r.tried,
             error: `${t.name} did not move after ${r.tried.length} ways (${r.tried.join("; ")}). It may already be at the ${a.direction === "up" ? "top" : "end"}. ` +
                    "Next: screen_look to see the window, or ui_click inside the list first, then scroll again." };
  }, 60);
}

export async function scrollFindWay(app, direction) {
  const t = await target(app, { reuse: true });
  if (t.error) return { ok: false, error: t.error };
  const r = await scrollVerified(t, direction === "up" ? "up" : "down", 2, ["cua", "bg", "keys"]);
  return r.ok ? { ok: true, way: r.way, t: { pid: t.pid, windowId: t.windowId, bundleId: t.bundleId, name: t.name } } : { ok: false, error: `could not scroll ${t.name} (${r.tried.join("; ")})` };
}
export async function scrollStep(t, way, direction, lines, opts = {}) { return SCROLL_WAYS[way](t, direction, lines, opts); }
export async function scrollSig(t) { return windowSig(t); }
export { sigDiff as scrollSigDiff };

export async function uiKey(args = {}) {
  if (isAndroidTarget(args?.app)) {
    return androidKey(args, { gate });
  }
  if (isWindowsTarget(args?.app)) {
    return windowsKey(args, { gate });
  }
  const { app, title, window_id, keys, times = 1, hold_ms = 0, allow_polite_hid = true, global, observe_after } = args;
  if (global || !app) {
    const keyList = (Array.isArray(keys) ? keys : String(keys || "").split("+")).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
    if (!keyList.length) return { ok: false, tier: 2, error: "keys required, e.g. [\"cmd\",\"space\"]" };
    const g = await gate({ tool: "ui_key", op: "key", keys: keyList, unknownTarget: true });
    if (g) return { ...g, tier: 2 };
    if (!(await axReady())) return { ok: false, tier: 2, error: `system-wide keys need ${agentTitle()}'s Accessibility permission` };
    if (await screenLocked()) return { ok: false, tier: 2, locked: true, error: LOCKED_HINT };
    const r = await axCall("key", { keys: keyList, times: Math.max(1, Math.min(20, Number(times) || 1)), hold_ms: Number(hold_ms) || 0, route: "hid" });
    return r.ok ? { ok: true, tier: 2, via: "system keyboard", pressed: keyList.join("+") } : { ok: false, tier: 2, error: `key: ${r.error}` };
  }
  return guardL7(async () => {
    const t = await target(app, { reuse: !window_id && !title, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const list = (Array.isArray(keys) ? keys : String(keys || "").split("+")).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
    if (!list.length) return { ok: false, tier: 2, error: "keys required, e.g. \"return\" or [\"cmd\",\"f\"]", app_bundle: t.bundleId };
    const g = await gate({ tool: "ui_key", op: "key", keys: list, app: t.name, bundle: t.bundleId });
    if (g) return { ...g, tier: 2, app_bundle: t.bundleId };
    const n = Math.max(1, Math.min(20, Number(times) || 1));
    if (await axReady()) {
      const r = await axKeys(t, list, n, { hold_ms, allow_polite_hid });
      if (r.ok) return attachObserveAfter(t, { ok: true, tier: 2, via: r.via, ...(r.menu ? { menu: r.menu } : {}), app: t.name, pressed: list.join("+"), times: n, app_bundle: t.bundleId }, { observe_after });
      if (r.locked || r.background_only || r.owner_active || r.user_interrupted) return { ...r, ok: false, tier: 2, app_bundle: t.bundleId };
    }
    const notReady = await ready();
    if (notReady) return { ok: false, tier: 2, error: notReady, app_bundle: t.bundleId };
    for (let i = 0; i < n; i++) {
      const r = list.length > 1 ? sc(await cua("hotkey", { pid: t.pid, window_id: t.windowId, keys: list }))
                                : sc(await cua("press_key", { pid: t.pid, window_id: t.windowId, key: list[0] }));
      const err = cuaError(r);
      if (err) return { ok: false, tier: 2, error: `key ${list.join("+")}: ${err}`, app_bundle: t.bundleId };
    }
    return attachObserveAfter(t, { ok: true, tier: 2, app: t.name, pressed: list.join("+"), times: n, app_bundle: t.bundleId }, { observe_after });
  }, 60);
}

export async function uiLook(args = {}, looksDir) {
  if (isAndroidTarget(args?.app)) {
    return androidObserve({ ...args, image: true }, looksDir);
  }
  if (isWindowsTarget(args?.app)) {
    return windowsLook(args, looksDir);
  }
  const { app, title, window_id } = args;
  return guardL7(async () => {
    const t = await target(app, { reuse: !window_id && !title, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const id = `l${Date.now().toString(36)}`;
    const png = join(looksDir, `${id}.png`), jpg = join(looksDir, `${id}.jpg`);
    // Fast native background path via river-core-v2 ScreenCaptureKit (~25-120ms, 0 focus steal, no cua-driver CLI or sips fork!)
    if (t.windowId && await coreV2Ready()) {
      const cap = await v2WindowCapture({ wid: t.windowId, path: jpg, scale: 2.0, maxDim: 1280, quality: 0.72 }).catch(() => null);
      if (cap?.ok && cap.w && cap.h) {
        const frame = Array.isArray(cap.frame) && cap.frame.length === 4
          ? { x: cap.frame[0], y: cap.frame[1], w: cap.frame[2], h: cap.frame[3] }
          : ((await axReady()) ? await windowFrame(t.pid, t.windowId) : null);
        if (frame) lastLook.set(t.bundleId, { frame, w: cap.w, h: cap.h });
        return {
          ok: true, tier: 2, engine: "river-core-v2", via: "window_capture (background)",
          app: t.name, window_id: t.windowId, look_id: id, image_size: [cap.w, cap.h],
          ...(frame ? { frame } : {}), app_bundle: t.bundleId,
        };
      }
    }
    const r = sc(await cua("get_window_state", { pid: t.pid, window_id: t.windowId, max_elements: 1, screenshot_out_file: png }, 15_000));
    const err = cuaError(r);
    if (err) return { ok: false, tier: 2, error: `screenshot: ${err}`, app_bundle: t.bundleId };
    try { await execFile("sips", ["-Z", "1280", "-s", "format", "jpeg", "-s", "formatOptions", "70", png, "--out", jpg], { timeout: 10_000 }); }
    catch (e) { return { ok: false, tier: 2, error: `convert: ${String(e.message).slice(0, 120)}`, app_bundle: t.bundleId }; }
    let size = null;
    try {
      const { stdout } = await execFile("sips", ["-g", "pixelWidth", "-g", "pixelHeight", jpg], { timeout: 5_000 });
      const w = Number((stdout.match(/pixelWidth: (\d+)/) || [])[1]), h = Number((stdout.match(/pixelHeight: (\d+)/) || [])[1]);
      const frame = (await axReady()) ? await windowFrame(t.pid, t.windowId) : null;
      if (w && frame) { lastLook.set(t.bundleId, { frame, w, h }); size = [w, h]; }
    } catch {}
    return { ok: true, tier: 2, app: t.name, look_id: id, ...(size ? { image_size: size } : {}), app_bundle: t.bundleId };
  }, 0);
}

export async function uiDrag(args = {}) {
  if (isAndroidTarget(args?.app)) {
    return androidDrag(args, { gate });
  }
  if (isWindowsTarget(args?.app)) {
    return windowsDrag(args);
  }
  const {
    app, title, window_id, to_app, to_title, to_window_id,
    from_element, to_element, from_label, to_label, from, to, rx1, ry1, rx2, ry2, to_rx, to_ry,
    modifiers, duration_ms, coalesce_safe, allow_polite_hid = true, verify_after, verify_roi, roi_min_pixels, roi_threshold, observe_after,
  } = args;
  return guardL7(async () => {
    const t = await target(app, { reuse: !window_id && !title, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const isCrossWindow = !!(to_app || to_window_id || (to_title && to_title !== title));
    const tDest = isCrossWindow ? await target(to_app || app, { reuse: !to_window_id && !to_title, title: to_title, window_id: to_window_id }) : t;
    if (tDest.error) return { ok: false, tier: 2, error: `destination window: ${tDest.error}`, app_bundle: t.bundleId };

    // Blast-Radius Consequence Gate: cross-window drag checks destination app (e.g. Finder -> Slack/Chrome triggers external upload gate!)
    const g = await gate({
      tool: "ui_drag", op: isCrossWindow ? "cross_window_drag" : "drag",
      label: isCrossWindow ? `drag from ${t.name} to ${tDest.name}` : "", role: "",
      app: tDest.name, bundle: tDest.bundleId,
    });
    if (g) return { ...g, tier: 2, app_bundle: t.bundleId };

    const resolveEndPoint = async (tgt, { el, lbl, xy, rx, ry, tag }) => {
      if (rx !== undefined && ry !== undefined && rx !== null && ry !== null) {
        const pt = await lookPoint(tgt.bundleId, tgt.pid, tgt.windowId, null, null, rx, ry);
        return pt || { error: `cannot resolve normalized ${tag} coordinates` };
      }
      if (el !== undefined && el !== null) {
        const s = snapshotFor(tgt.bundleId, tgt.windowId);
        if (!s || (s.via !== "ax" && s.via !== "ocr")) return { error: `call ui_inspect on ${tgt.name} first` };
        return center(s.els.get(Number(el))?.frame) || { error: `${tag} element ${el} has no position` };
      }
      if (lbl) {
        let s = snapshotFor(tgt.bundleId, tgt.windowId);
        if (!s || (s.via !== "ax" && s.via !== "ocr")) { const tr = await readWindowSurface(tgt); if (tr) s = tr.snap; }
        const hit = s ? findInTree(s.list || [...s.els.values()], { label: lbl }) : null;
        return center(hit?.frame) || { error: `${tag} label "${lbl}" not found in ${tgt.name}` };
      }
      if (Array.isArray(xy) && xy.length === 2) {
        const lp = await lookPoint(tgt.bundleId, tgt.pid, tgt.windowId, xy[0], xy[1]);
        return lp || { localOnly: true, x: Number(xy[0]), y: Number(xy[1]) };
      }
      return { error: `${tag} needed: element_index, label, [x, y], or normalized rx/ry` };
    };

    const a = await resolveEndPoint(t, { el: from_element, lbl: from_label, xy: from, rx: rx1, ry: ry1, tag: "from" });
    const b = await resolveEndPoint(tDest, { el: to_element, lbl: to_label, xy: to, rx: to_rx ?? rx2, ry: to_ry ?? ry2, tag: "to" });
    if (a.error || b.error) return { ok: false, tier: 2, error: a.error || b.error, app_bundle: t.bundleId };
    const hasMods = Array.isArray(modifiers) && modifiers.length > 0;
    const runVerified = (fn) => withRoiVerify({ wid: tDest.windowId, pid: tDest.pid, verify_after, verify_roi, roi_min_pixels, roi_threshold }, fn);

    const doPoliteHidDrag = async () => {
      if (a.localOnly || b.localOnly) return { ok: false, tier: 2, error: "cannot place drag points: call ui_look first", app_bundle: t.bundleId };
      if (!(await axReady())) return { ok: false, tier: 2, error: `drag needs ${agentTitle()}'s Accessibility permission`, app_bundle: t.bundleId };
      if (allow_polite_hid === false) return { ok: false, tier: 2, background_only: true, error: "drag requires polite_hid on this target", app_bundle: t.bundleId };
      return runPoliteHid(t, async () => {
        const r = await axCall("drag", {
          x1: a.x, y1: a.y, x2: b.x, y2: b.y, expected_pid: t.pid,
          modifiers: Array.isArray(modifiers) ? modifiers : [],
          duration_ms: Math.min(Math.max(Number(duration_ms) || 400, 150), 3000), route: "hid", restore: true,
        }, 8_000);
        if (r?.user_interrupted) recordUserInterruption();
        if (r?.blocked || r?.security_dialog_detected || r?.occluded) return { ...r, ok: false, tier: 2, app_bundle: t.bundleId };
        return r?.ok
          ? { ok: true, tier: 2, via: isCrossWindow ? "polite_hid cross-window drag (cursor+focus restored)" : "polite_hid drag (cursor+focus restored)", app: t.name, ...(isCrossWindow ? { to_app: tDest.name } : {}), from: a, to: b, app_bundle: t.bundleId }
          : { ok: false, tier: 2, error: `drag: ${r?.error || "failed"}`, ...(r?.user_interrupted ? { user_interrupted: true } : {}), app_bundle: t.bundleId };
      });
    };

    // Same-window background SkyLight drag (0 focus steal, 0 cursor hijack!) unless cross-window, modifiers, or known bg_rejected!
    const profile = getBgInputProfile(t.bundleId);
    const opaque = isOpaqueSurface(t.bundleId);
    if (!isCrossWindow && !hasMods && profile !== "bg_rejected" && t.windowId && await coreV2Ready()) {
      const f = (!a.localOnly || !b.localOnly) ? await windowFrame(t.pid, t.windowId) : null;
      const x1 = a.localOnly ? a.x : (f ? a.x - f.x : null);
      const y1 = a.localOnly ? a.y : (f ? a.y - f.y : null);
      const x2 = b.localOnly ? b.x : (f ? b.x - f.x : null);
      const y2 = b.localOnly ? b.y : (f ? b.y - f.y : null);
      if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) {
        const runBg = () => v2Drag({
          pid: t.pid, wid: t.windowId, x1, y1, x2, y2,
          durationMs: Math.min(Math.max(Number(duration_ms) || 240, 40), 3000),
          coalesceSafe: !!coalesce_safe,
        });
        if (opaque && profile === null) {
          const probe = await probeWindowVisualDiff(t, runBg, { settleMs: 160 });
          if (probe.res?.ok && (!probe.checked || probe.changed)) {
            if (probe.checked && probe.changed) recordBgInputResult(t.bundleId, { bgChanged: true });
            return attachObserveAfter(t, { ok: true, tier: 2, engine: "river-core-v2", via: "SkyLight stroke_batch (background, verified)", app: t.name, from: a, to: b, events: probe.res.events, exec_ms: probe.res.exec_ms, app_bundle: t.bundleId }, { observe_after });
          }
          const hidProbe = await probeWindowVisualDiff(t, doPoliteHidDrag, { settleMs: 180 });
          if (hidProbe.res?.ok && hidProbe.checked) recordBgInputResult(t.bundleId, { bgChanged: false, hidChanged: hidProbe.changed });
          return attachObserveAfter(t, hidProbe.res, { observe_after });
        }
        return runVerified(async () => {
          const r = await runBg();
          if (r?.ok) {
            return attachObserveAfter(t, {
              ok: true, tier: 2, engine: "river-core-v2", via: "SkyLight stroke_batch (river-core-v2, background)",
              app: t.name, from: a, to: b, events: r.events, exec_ms: r.exec_ms, app_bundle: t.bundleId,
            }, { observe_after });
          }
          return { ok: false, tier: 2, error: `v2 drag: ${r?.error || "failed"}`, app_bundle: t.bundleId };
        });
      }
    }
    return runVerified(async () => attachObserveAfter(tDest, await doPoliteHidDrag(), { observe_after }));
  }, 60);
}

// Matrix Gap #3: Universal Zoom (in / out / reset) — background AX menu / Cmd+=/-/0 first, Polite HID fallback!
export async function uiZoom({ app, title, window_id, direction = "in", steps = 2, allow_polite_hid = true, observe_after } = {}) {
  if (isWindowsTarget(app)) {
    return windowsZoom({ app, title, window_id, direction, steps, observe_after });
  }
  return guardL7(async () => {
    const t = await target(app, { reuse: !window_id && !title, title, window_id });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const dir = String(direction || "in").toLowerCase();
    const key = dir === "out" ? ["cmd", "-"] : (dir === "reset" ? ["cmd", "0"] : ["cmd", "="]);
    const n = dir === "reset" ? 1 : Math.max(1, Math.min(10, Number(steps) || 2));
    const r = await axKeys(t, key, n, { allow_polite_hid });
    if (!r?.ok) return { ...r, ok: false, tier: 2, app_bundle: t.bundleId };
    return attachObserveAfter(t, { ok: true, tier: 2, app: t.name, direction: dir, steps: n, via: r.via, app_bundle: t.bundleId }, { observe_after });
  }, 60);
}

// Matrix Gap #2 + Blast-Radius Guard #4: Universal macOS XPC Open/Save File Dialog Selector (`NSOpenPanel`/`NSSavePanel`)!
export async function uiFileDialog({ app, path: filePath, action = "open", confirm = false, allow_polite_hid = true, observe_after } = {}) {
  const fp = String(filePath || "").trim();
  if (!fp) return { ok: false, tier: 2, error: "path is required for file_dialog" };
  // Blast-Radius Guard #4: NEVER auto-upload/select sensitive credential/key files unless explicitly confirmed!
  const sens = isSensitiveFilePath(fp);
  if (sens.sensitive && !confirm) {
    return {
      ok: false, tier: 2, blocked: true, sensitive_path: true, needs_owner: true,
      error: `Blocked sensitive file path "${fp}" (${sens.reason}). Ask owner for explicit confirmation before touching credentials or keys.`,
    };
  }
  return guardL7(async () => {
    const t = app ? await target(app, { reuse: true }) : { pid: 0, windowId: 0, name: "Open/Save Panel", bundleId: "com.apple.appkit.xpc.openAndSavePanelService" };
    if (t.error) return { ok: false, tier: 2, error: t.error };
    const g = await gate({ tool: "ui_file_dialog", op: "file_dialog", label: `${action} ${fp}`, role: "AXSheet", app: t.name, bundle: t.bundleId });
    if (g) return { ...g, tier: 2, app_bundle: t.bundleId };
    const xp = await axCall("xpc_panels", {}, 2_500).catch(() => null);
    if (xp?.security_dialogs?.length) {
      return { ok: false, tier: 2, blocked: true, security_dialog_detected: true, needs_owner: true, security_dialogs: xp.security_dialogs, error: "OS security dialog detected — hard-stopped for owner" };
    }
    const panel = (xp?.panels || [])[0] || null;
    if (allow_polite_hid === false) {
      return { ok: false, tier: 2, background_only: true, xpc_panel: panel ? { pid: panel.pid, window_id: panel.window_id } : null, error: "file_dialog Go-to-Folder requires polite_hid" };
    }
    const leaseTarget = panel ? { pid: panel.pid, windowId: panel.window_id, name: panel.owner, bundleId: t.bundleId } : t;
    const res = await runPoliteHid(leaseTarget, async () => {
      // Open standard macOS "Go to Folder" path input (Cmd+Shift+G), inject exact path via Telex-safe Unicode, confirm path!
      await axCall("key", { keys: ["cmd", "shift", "g"], times: 1, route: "hid" }, 3_000);
      await sleep(220);
      await axCall("key", { keys: ["cmd", "a"], times: 1, route: "hid" }, 2_000).catch(() => {});
      const tr = await axCall("text", { text: fp, route: "hid" }, 8_000);
      if (!tr?.ok) return { ok: false, error: tr?.error || "failed typing file path" };
      await sleep(140);
      await axCall("key", { keys: ["return"], times: 1, route: "hid" }, 2_000);
      if (action === "open" || action === "save") {
        await sleep(320);
        await axCall("key", { keys: ["return"], times: 1, route: "hid" }, 2_000);
      }
      return { ok: true, tier: 2, via: "polite_hid xpc file_dialog (Telex-safe, focus restored)", app: t.name, path: fp, action, xpc_pid: panel?.pid || null, app_bundle: t.bundleId };
    });
    return attachObserveAfter(t, res, { observe_after });
  }, 80);
}

// ── RIVER CUA v2 Native High-Throughput & Closed-Loop Primitives ──────────────
// Every write action passes through the same consequence gate; read-only verification runs <0.5ms.
export async function uiBatch({ app, title, window_id, strokes, bin_b64, bin_path, pace_us, stroke_gap_us, coalesce_safe, verify_after, verify_roi, roi_min_pixels, roi_threshold } = {}) {
  if (!(await coreV2Ready())) return { ok: false, tier: 2, error: "river-core-v2 is not available" };
  const t = await target(app, { reuse: !window_id && !title, title, window_id });
  if (t.error) return { ok: false, tier: 2, error: t.error };
  const g = await gate({ tool: "ui_batch", op: "batch", label: "", role: "", app: t.name, bundle: t.bundleId });
  if (g) return { ...g, tier: 2 };
  return withRoiVerify({ wid: t.windowId, pid: t.pid, verify_after, verify_roi, roi_min_pixels, roi_threshold }, async () => {
    const r = await v2StrokeBatch({
      pid: t.pid, wid: t.windowId, strokes, binB64: bin_b64, binPath: bin_path,
      paceUs: pace_us, strokeGapUs: stroke_gap_us, coalesceSafe: coalesce_safe,
    });
    return r?.ok
      ? { ok: true, tier: 2, engine: "river-core-v2", app: t.name, window_id: t.windowId, strokes: r.strokes, events: r.events, exec_ms: r.exec_ms, front_unchanged: true, cursor_moved: false }
      : { ok: false, tier: 2, error: r?.error || "stroke_batch failed" };
  });
}

export async function uiInterleave({ jobs = [], chunk_strokes = 16, coalesce_safe = true } = {}) {
  if (!(await coreV2Ready())) return { ok: false, tier: 2, error: "river-core-v2 is not available" };
  if (!Array.isArray(jobs) || !jobs.length) return { ok: false, tier: 2, error: "jobs array required" };
  const { writeFileSync, unlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { encodeStrokeBatch } = await import("./core-v2.js");
  const resolved = [];
  const tempBins = [];
  try {
    for (let idx = 0; idx < jobs.length; idx++) {
      const j = jobs[idx];
      let pid = j.pid, wid = j.window_id;
      let appName = j.app || "", bundle = "";
      if ((!pid || !wid) && j.app) {
        const t = await target(j.app, { reuse: false, title: j.title, window_id: j.window_id });
        if (t.error) return { ok: false, tier: 2, error: `job ${j.app}: ${t.error}` };
        pid = t.pid; wid = t.windowId; appName = t.name; bundle = t.bundleId;
      }
      const g = await gate({ tool: "ui_interleave", op: "batch", label: "", role: "", app: appName, bundle });
      if (g) return { ...g, tier: 2 };
      let binPath = j.bin_path;
      if (!binPath && Array.isArray(j.strokes) && j.strokes.length) {
        const f = join(tmpdir(), `river-interleave-${process.pid}-${Date.now()}-${idx}.bin`);
        writeFileSync(f, Buffer.from(encodeStrokeBatch(j.strokes), "base64"));
        tempBins.push(f);
        binPath = f;
      }
      if (!binPath) return { ok: false, tier: 2, error: `job ${idx} requires bin_path or strokes array` };
      resolved.push({ pid: Number(pid), window_id: Number(wid), bin_path: binPath });
    }
    const r = await v2StrokeInterleave({ jobs: resolved, chunkStrokes: chunk_strokes, coalesceSafe: coalesce_safe });
    return r?.ok
      ? { ok: true, tier: 2, engine: "river-core-v2", windows: r.windows, exec_ms: r.exec_ms, jobs: r.jobs, front_unchanged: true, cursor_moved: false }
      : { ok: false, tier: 2, error: r?.error || "stroke_interleave failed" };
  } finally {
    for (const f of tempBins) { try { unlinkSync(f); } catch {} }
  }
}

export async function uiAutoPace({ app, x = 200, y = 200, w = 120, scale = 1.0 } = {}) {
  if (!(await coreV2Ready())) return { ok: false, tier: 2, error: "river-core-v2 is not available" };
  const t = await target(app, { reuse: true });
  if (t.error) return { ok: false, tier: 2, error: t.error };
  const g = await gate({ tool: "ui_auto_pace", op: "batch", label: "auto_pace_probe", role: "", app: t.name, bundle: t.bundleId });
  if (g) return { ...g, tier: 2 };
  const r = await v2AutoPace({ pid: t.pid, wid: t.windowId, x, y, w, scale });
  return r?.ok
    ? { ok: true, tier: 2, engine: "river-core-v2", app: t.name, window_id: t.windowId, ...r, front_unchanged: true, cursor_moved: false }
    : { ok: false, tier: 2, error: r?.error || "auto_pace_probe failed" };
}

export async function uiVerifyRoi({ app, roi, save_baseline = false, threshold = 15, min_pixels = 5, ref_path, off_x = 0, off_y = 0, tile_size = 16, scale = 1.0 } = {}) {
  if (!(await coreV2Ready())) return { ok: false, tier: 2, error: "river-core-v2 is not available" };
  const t = await target(app, { reuse: true });
  if (t.error) return { ok: false, tier: 2, error: t.error };
  if (ref_path) {
    const r = await v2GpuSsim({ wid: t.windowId, refPath: ref_path, offX: off_x, offY: off_y, tileSize: tile_size, scale });
    return r?.ok
      ? { ok: true, tier: 2, engine: "river-core-v2", app: t.name, window_id: t.windowId, ...r }
      : { ok: false, tier: 2, error: r?.error || "gpu_ssim failed" };
  }
  const r = await v2VerifyRoi({ wid: t.windowId, roi, saveBaseline: !!save_baseline, threshold, minPixels: min_pixels, scale, keepStream: !!save_baseline });
  return r?.ok
    ? { ok: true, tier: 2, engine: "river-core-v2", app: t.name, window_id: t.windowId, met: save_baseline ? true : !!r.verified, ...r }
    : { ok: false, tier: 2, error: r?.error || "roi_diff_verify failed" };
}

export async function uiReflex({ app, action = "start", ...rest } = {}) {
  if (!(await coreV2Ready())) return { ok: false, tier: 2, error: "river-core-v2 is not available" };
  const t = await target(app, { reuse: true });
  if (t.error) return { ok: false, tier: 2, error: t.error };
  if (action === "stop") {
    const r = await v2ReflexStop({ wid: t.windowId });
    return r?.ok ? { ok: true, tier: 2, engine: "river-core-v2", app: t.name, ...r } : { ok: false, tier: 2, error: r?.error || "reflex_stop failed" };
  }
  const g = await gate({ tool: "ui_reflex", op: "batch", label: `reflex_${rest.mode || "target"}`, role: "", app: t.name, bundle: t.bundleId });
  if (g) return { ...g, tier: 2 };
  const r = await v2ReflexStart({ pid: t.pid, wid: t.windowId, ...rest });
  return r?.ok ? { ok: true, tier: 2, engine: "river-core-v2", app: t.name, ...r } : { ok: false, tier: 2, error: r?.error || "reflex_start failed" };
}

export async function uiRecord({ app, action = "start", rec_id, path, fps = 60, scale = 1.0, display_id = 0, max_width = 2560, crop } = {}) {
  if (!(await coreV2Ready())) return { ok: false, tier: 2, error: "river-core-v2 is not available" };
  let wid = 0, appName = app || "display";
  if (app && !display_id) {
    const t = await target(app, { reuse: true });
    if (t.error) return { ok: false, tier: 2, error: t.error };
    wid = t.windowId; appName = t.name;
  }
  if (action === "stop") {
    const r = await v2RecStop({ wid, recId: rec_id });
    return r?.ok ? { ok: true, tier: 2, engine: "river-core-v2", app: appName, ...r } : { ok: false, tier: 2, error: r?.error || "rec_stop failed" };
  }
  const r = await v2RecStart({ wid, recId: rec_id, path, fps, scale, displayId: display_id, maxWidth: max_width, crop });
  return r?.ok ? { ok: true, tier: 2, engine: "river-core-v2", app: appName, ...r } : { ok: false, tier: 2, error: r?.error || "rec_start failed" };
}

export { coreV2Status };

export async function clipboard({ action = "get", text } = {}) {
  if (String(action) === "set") {
    const value = String(text ?? "");
    await new Promise((resolve, reject) => {
      const p = spawn("/usr/bin/pbcopy", [], { env: UTF8_ENV });
      p.on("error", reject);
      p.on("close", resolve);
      p.stdin.end(value);
    });
    return { ok: true, set_chars: value.length };
  }
  const { stdout } = await execFile("/usr/bin/pbpaste", [], { timeout: 5_000, maxBuffer: 4_000_000, env: UTF8_ENV });
  return { ok: true, chars: stdout.length, truncated: stdout.length > 8_000, text: stdout.slice(0, 8_000) };
}

export async function listAppWindows(appQuery) {
  const t = await target(appQuery, { reuse: false });
  if (t.error) return { ok: false, error: t.error, windows: [] };
  if (await axReady()) {
    const r = await axCall("windows", { pid: t.pid }, 3_000);
    if (r?.ok && Array.isArray(r.windows)) {
      return { ok: true, pid: t.pid, app: t.name, bundleId: t.bundleId, windows: r.windows.filter((w) => Number(w.window_id) > 0) };
    }
  }
  return { ok: true, pid: t.pid, app: t.name, bundleId: t.bundleId, windows: t.windowId ? [{ window_id: t.windowId, title: t.winTitle || "" }] : [] };
}

export async function uiDeepLink(args = {}) {
  if (isWindowsTarget(args?.app)) {
    return windowsLaunch(args, { gate });
  }
  if (isAndroidTarget(args?.app || "android")) {
    return androidDeepLink(args, { gate });
  }
  return { ok: false, error: "deep_link is supported on Android ADB (`android:<serial>`) and Windows (`win:<host>`) targets" };
}

export async function uiAndroidDevices() {
  return androidDevices();
}

export async function uiWinTargets() {
  return windowsTargets();
}

export async function uiWinLaunch(args = {}) {
  return windowsLaunch(args, { gate });
}

export async function uiWinControl(args = {}) {
  return windowsWindowControl(args);
}

export async function uiVDisplay({ op = "status", app, title, window_id, width = 1280, height = 800, name = "RIVER CUA Space" } = {}) {
  const mode = String(op || "status").toLowerCase();
  if (mode === "status") return vdisplayStatus();
  if (mode === "start") return vdisplayStart({ width, height, name });
  if (mode === "stop") return vdisplayStop();
  if (mode === "move" || mode === "restore") {
    if (!app) return { ok: false, error: `vdisplay ${mode} requires app` };
    const t = await target(app, { reuse: false, title, window_id });
    if (t.error) return { ok: false, error: t.error };
    if (mode === "restore") return vdisplayRestoreWindow({ pid: t.pid, window_id: t.windowId });
    return vdisplayMoveWindow({ pid: t.pid, window_id: t.windowId, app: t.name, width, height, auto_start: true });
  }
  return { ok: false, error: `unknown vdisplay op "${op}" (expected start|move|restore|status|stop)` };
}

// Helper for stream-engine.js: run a multi-step stream under ONE shared Polite HID batch context!
export async function withStreamBatchContext(fn) {
  const batchRestore = { prevPid: null, targetPid: null, politeLease: null };
  const prevBatch = activeBatchRestore;
  activeBatchRestore = batchRestore;
  try {
    return await fn(batchRestore);
  } finally {
    activeBatchRestore = prevBatch;
    if (batchRestore.politeLease) {
      await releasePoliteHidLease(batchRestore.politeLease, {
        restoreCursorFn: (pt) => axCall("move", { x: pt.x, y: pt.y }, 1_500),
      });
    }
  }
}

export { cua as cuaCall, ready as cuaReady, sc as cuaSc, cuaError };
export { target as uiTarget, windowFrame, withBriefFrontRestore, readCompactTree, readOcrTree, readWindowSurface, clearSnapshot, ensureOpaqueChecked };   // V17 + v4.3 swarm/stream/draw/ocr helpers
// Modifier shortcut fallback: briefly activates target window and restores previous app via guardL7.
export async function keysToWindow(t, list, times = 1) {
  return guardL7(async () => ({ ...(await axKeys(t, list, times)), app_bundle: t.bundleId }));
}
