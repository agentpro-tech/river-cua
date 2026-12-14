// RIVER CUA 4.5 — Headless Virtual Display Isolation (`river-vdisplay` + `river-ax place`)
// Isolates background GUI workers (scrcpy, Android Emulator, browsers, etc.) onto a macOS CGVirtualDisplay
// off the user's main workspace, saving every moved window's original frame so `restore` or `stop` ALWAYS puts it back.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { axCall, axReady } from "./ax.js";

const HERE = dirname(fileURLToPath(import.meta.url));

function findVDisplayBin() {
  const candidates = [
    process.env.RIVER_VDISPLAY_BIN,
    join(HERE, "..", "native", "build", "river-vdisplay"),
    join(HERE, "..", "..", "..", "native", "build", "river-vdisplay"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

// macOS 26.4+ requires short side >= 540pt for Retina HiDPI CGVirtualDisplay stability
function clampSize(w, h) {
  let W = Math.max(540, Math.min(2560, Math.round(Number(w) || 1280)));
  let H = Math.max(540, Math.min(1800, Math.round(Number(h) || 800)));
  const s = Math.min(W, H);
  if (s < 540) {
    const k = 540 / s;
    W = Math.round(W * k);
    H = Math.round(H * k);
  }
  return { w: W & ~1, h: H & ~1 };
}

let child = null;
let info = null; // { display_id, w, h, x, y, name }
let starting = null;
const movedWindows = new Map(); // `${pid}:${wid}` -> { pid, wid, app, original_frame }

async function refreshBounds() {
  if (!info) return info;
  const r = await axCall("screens", {}, 3_000).catch(() => null);
  const hit = (r?.screens || []).find((s) => s.name === info.name)
    || (r?.screens || []).find((s) => Math.abs(s.w - info.w) <= 4 && Math.abs(s.h - info.h) <= 4);
  if (hit) info = { ...info, x: hit.x, y: hit.y, vx: hit.vx, vy: hit.vy, vw: hit.vw, vh: hit.vh };
  return info;
}

export async function vdisplayStart({ width = 1280, height = 800, name = "RIVER CUA Space" } = {}) {
  const bin = findVDisplayBin();
  if (!existsSync(bin)) {
    return { ok: false, error: `river-vdisplay binary not found at ${bin}` };
  }
  const { w, h } = clampSize(width, height);
  if (child && !child.killed && child.exitCode === null && info) {
    await refreshBounds();
    return { ok: true, reused: true, display: info };
  }
  if (starting) return starting;

  starting = (async () => {
    const p = spawn(bin, [String(w), String(h), name], { stdio: ["pipe", "pipe", "pipe"] });
    child = p;
    const ready = await new Promise((resolve) => {
      const t = setTimeout(() => resolve({ ok: false, error: "river-vdisplay timed out starting CGVirtualDisplay" }), 6_000);
      const rl = createInterface({ input: p.stdout });
      rl.once("line", (line) => {
        clearTimeout(t);
        rl.close();
        try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: line }); }
      });
      p.once("exit", (code) => {
        clearTimeout(t);
        rl.close();
        resolve({ ok: false, error: `river-vdisplay exited early (${code})` });
      });
    });
    if (!ready?.ok) {
      try { p.kill("SIGTERM"); } catch {}
      if (child === p) child = null;
      return { ok: false, error: ready?.error || "failed to start virtual display" };
    }
    p.on("exit", () => { if (child === p) { child = null; info = null; } });
    info = {
      display_id: Number(ready.display_id),
      w: Number(ready.width ?? ready.w ?? w),
      h: Number(ready.height ?? ready.h ?? h),
      x: ready.x !== undefined ? Number(ready.x) : undefined,
      y: ready.y !== undefined ? Number(ready.y) : undefined,
      hidpi: !!ready.hidpi,
      name,
    };
    // Wait briefly for CoreGraphics display list to settle, then enrich with visibleFrame if NSScreen exposes it
    await new Promise((r) => setTimeout(r, 350));
    await refreshBounds();
    return { ok: true, reused: false, display: info };
  })().finally(() => { starting = null; });

  return starting;
}

export async function vdisplayMoveWindow({ pid, window_id, app = "", width, height, auto_start = true } = {}) {
  if (!(await axReady())) return { ok: false, error: "Accessibility permission required to place windows on virtual display" };
  if (!info && auto_start) {
    const st = await vdisplayStart({ width: width || 1280, height: height || 800 });
    if (!st.ok) return st;
  }
  if (!info) return { ok: false, error: "virtual display is not active; call op:'start' first" };
  await refreshBounds();
  if (info.x === undefined || info.y === undefined) {
    return { ok: false, error: "virtual display started but macOS NSScreen bounds were not found" };
  }
  const winList = await axCall("windows", { pid }, 3_000).catch(() => null);
  const wObj = (winList?.windows || []).find((x) => x.window_id === window_id) || (winList?.windows || [])[0];
  const orig = wObj?.frame || null;
  const targetW = Math.min(Math.round(Number(width) || orig?.w || 960), info.vw || info.w);
  const targetH = Math.min(Math.round(Number(height) || orig?.h || 720), (info.vh || info.h) - 25);
  const tx = Math.round((info.vx ?? info.x) + Math.max(0, ((info.vw || info.w) - targetW) / 2));
  const ty = Math.round((info.vy ?? (info.y + 25)) + Math.max(0, (((info.vh || (info.h - 25)) - targetH) / 2)));

  const placed = await axCall("place", { pid, window_id, x: tx, y: ty, width: targetW, height: targetH }, 6_000);
  const finalFrame = placed?.frame || null;
  // Verify the window ACTUALLY landed inside the virtual display bounds (some OS/Continuity apps snap back!)
  const insideVDisplay = !!(finalFrame
    && finalFrame.x >= info.x - 40
    && finalFrame.x < info.x + info.w
    && finalFrame.y >= info.y - 40
    && finalFrame.y < info.y + info.h);

  const key = `${pid}:${window_id}`;
  if (insideVDisplay && orig && !movedWindows.has(key)) {
    movedWindows.set(key, { pid, window_id, app, original_frame: orig });
  }
  return {
    ok: insideVDisplay,
    landed_on_vdisplay: insideVDisplay,
    app,
    pid,
    window_id,
    display: info,
    requested_frame: { x: tx, y: ty, w: targetW, h: targetH },
    actual_frame: finalFrame,
    original_frame: orig,
    ...(insideVDisplay ? {} : {
      os_rejected_move: true,
      error: `${app || `pid ${pid}`} did not stay inside virtual display (${info.x},${info.y} ${info.w}x${info.h}); macOS snapped it to (${finalFrame?.x},${finalFrame?.y})`,
    }),
  };
}

export async function vdisplayRestoreWindow({ pid, window_id } = {}) {
  const key = `${pid}:${window_id}`;
  const saved = movedWindows.get(key);
  if (!saved?.original_frame) return { ok: false, error: "no saved original position for that window" };
  const f = saved.original_frame;
  const r = await axCall("place", { pid: saved.pid, window_id: saved.window_id, x: f.x, y: f.y, width: f.w, height: f.h }, 5_000);
  movedWindows.delete(key);
  return { ok: !!r?.ok, restored: true, frame: r?.frame || f };
}

export async function vdisplayStatus() {
  const active = !!(child && !child.killed && child.exitCode === null && info);
  if (active) await refreshBounds();
  return {
    ok: true,
    active,
    binary: findVDisplayBin(),
    binary_exists: existsSync(findVDisplayBin()),
    display: active ? info : null,
    moved_windows: [...movedWindows.values()],
  };
}

export async function vdisplayStop() {
  const restored = [];
  for (const [, entry] of [...movedWindows.entries()]) {
    const f = entry.original_frame;
    if (f) {
      const r = await axCall("place", { pid: entry.pid, window_id: entry.window_id, x: f.x, y: f.y, width: f.w, height: f.h }, 4_000).catch(() => null);
      restored.push({ app: entry.app, pid: entry.pid, window_id: entry.window_id, ok: !!r?.ok });
    }
    movedWindows.delete(`${entry.pid}:${entry.window_id}`);
  }
  const p = child;
  child = null;
  info = null;
  if (p && !p.killed && p.exitCode === null) {
    try { p.stdin?.write("quit\n"); } catch {}
    await new Promise((r) => setTimeout(r, 250));
    try { if (p.exitCode === null) p.kill("SIGTERM"); } catch {}
  }
  return { ok: true, stopped: true, restored_windows: restored };
}
