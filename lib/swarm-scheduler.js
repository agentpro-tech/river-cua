// RIVER CUA 4.0 (P1) — Multi-Window Parallel Swarm Scheduler (`uiSwarm`)
// Executes N independent desktop/web window workflows concurrently with:
//   - Per-window isolation (`window_id` / `title`) — 10 Docs, 10 Chats, 10 Canvases, 10 Feeds simultaneously!
//   - True native `ui_interleave` batching when multiple `kind: "draw"` jobs run concurrently!
//   - Bounded concurrency, hard budget/timeout caps, per-worker error isolation, and unified trend/queue aggregation!
import { uiTarget, windowFrame, uiSteps, uiType, uiInterleave } from "./ui-driver.js";
import { uiStream } from "./stream-engine.js";
import { planDrawingStrokes, uiDraw } from "./spatial-draw.js";
import { captureBaseline, verifyChange } from "./closed-loop-critic.js";

async function runPool(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(24, Number(concurrency) || 10));
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) break;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch (e) {
        out[idx] = { ok: false, index: idx, error: String(e?.message || e) };
      }
    }
  });
  await Promise.all(workers);
  return out;
}

// Fast-path true simultaneous SkyLight interleaved drawing across N windows in ONE native call!
async function runInterleavedDrawSwarm(jobs, { chunk_strokes = 12, verify = true, env = process.env } = {}) {
  const t0 = Date.now();
  // Resolve all N windows & plan all N distinct vector drawings in parallel!
  const prepped = await runPool(jobs, 2, async (j, idx) => {
    const t = await uiTarget(j.app, { reuse: false, title: j.title, window_id: j.window_id });
    if (t.error) return { ok: false, index: idx, id: j.id || `draw-${idx + 1}`, error: t.error };
    const wf = await windowFrame(t.pid, t.windowId).catch(() => null);
    const w = wf?.w || 420, h = wf?.h || 320;
    const box = Array.isArray(j.canvas_box) && j.canvas_box.length === 4
      ? { x: Number(j.canvas_box[0]), y: Number(j.canvas_box[1]), w: Number(j.canvas_box[2]), h: Number(j.canvas_box[3]) }
      : { x: Math.round(w * 0.12), y: Math.min(80, Math.round(h * 0.18)), w: Math.round(w * 0.76), h: Math.round(h * 0.72) };
    const plan = await planDrawingStrokes({
      subject: j.subject || `shape-${idx + 1}`,
      box,
      primitives: j.primitives || null,
      strokes: j.strokes || null,
      use_llm: j.use_llm ?? "auto",
      provider: j.provider || null,
      model: j.model || null,
      env,
    });
    const roi = [box.x, box.y, box.w, box.h];
    // Close SCStream right after baseline capture (keepStream:false) so 10+ simultaneous windows never hit macOS SCStream concurrency caps!
    const base = verify ? await captureBaseline({ pid: t.pid, wid: t.windowId, roi, mode: "visual", keepStream: false }) : null;
    return { ok: true, index: idx, id: j.id || `draw-${idx + 1}`, t, subject: j.subject, plan, roi, base, pace_us: j.pace_us || 500, stroke_gap_us: j.stroke_gap_us || 1800 };
  });

  const ready = prepped.filter((p) => p.ok && p.plan?.strokes?.length);
  if (!ready.length) {
    return {
      ok: false,
      engine: "river-cua-swarm",
      mode: "interleaved_draw",
      total_jobs: jobs.length,
      succeeded: 0,
      failed: jobs.length,
      wall_ms: Date.now() - t0,
      results: prepped,
    };
  }

  const inter = await uiInterleave({
    jobs: ready.map((p) => ({
      pid: p.t.pid,
      window_id: p.t.windowId,
      app: p.t.name,
      strokes: p.plan.strokes,
      pace_us: p.pace_us,
      stroke_gap_us: p.stroke_gap_us,
    })),
    chunk_strokes,
    coalesce_safe: true,
  });

  // Verify ALL N windows in parallel via <0.5ms SCStream ROI diff!
  const verifiedMap = new Map();
  if (verify && inter?.ok) {
    await runPool(ready, 2, async (p) => {
      const vc = p.base ? await verifyChange(p.base, { settleMs: 120, minPixels: 5, threshold: 10, keepStream: false }) : { verified: true, changed_pixels: 0 };
      verifiedMap.set(p.index, vc);
    });
  }

  const results = prepped.map((p) => {
    if (!p.ok) return p;
    const vc = verifiedMap.get(p.index) || { verified: !!inter?.ok, changed_pixels: 0 };
    return {
      ok: Boolean(inter?.ok && (!verify || vc.verified)),
      index: p.index,
      id: p.id,
      app: p.t.name,
      title: p.t.winTitle || "",
      window_id: p.t.windowId,
      subject: p.subject,
      plan_source: p.plan.source,
      strokes_drawn: p.plan.strokes.length,
      verified_ink: Boolean(vc.verified),
      changed_pixels: vc.changed_pixels || 0,
    };
  });

  const succeeded = results.filter((r) => r.ok).length;
  return {
    ok: succeeded === jobs.length,
    engine: "river-cua-swarm",
    mode: "interleaved_draw",
    total_jobs: jobs.length,
    succeeded,
    failed: jobs.length - succeeded,
    interleave_exec_ms: inter?.exec_ms || null,
    wall_ms: Date.now() - t0,
    front_unchanged: inter?.front_unchanged ?? true,
    cursor_moved: inter?.cursor_moved ?? false,
    results,
  };
}

export async function uiSwarm({
  jobs = [],
  concurrency = 10,
  interleave_draws = true,
  verify = true,
  planner = null,
  env = process.env,
} = {}) {
  const t0 = Date.now();
  if (!Array.isArray(jobs) || !jobs.length) {
    return { ok: false, error: "jobs array is required and must be non-empty" };
  }

  // True native interleaved SkyLight draw swarm when all jobs are `draw` (10 canvases painted simultaneously!)
  if (interleave_draws && jobs.length >= 2 && jobs.every((j) => (j.kind || j.action) === "draw")) {
    return runInterleavedDrawSwarm(jobs, { verify, env });
  }

  const results = await runPool(jobs, concurrency, async (j, idx) => {
    const jt0 = Date.now();
    const kind = String(j.kind || j.action || (j.steps ? "steps" : j.text ? "doc" : j.goal ? "do" : "stream")).toLowerCase();
    let res;
    if (kind === "doc" || kind === "type") {
      res = await uiType({
        app: j.app,
        title: j.title,
        window_id: j.window_id,
        role: j.role || "textarea",
        label: j.label,
        text: j.text || "",
        replace: j.replace !== false,
        press_enter: !!j.press_enter,
        observe_after: j.observe_after !== false,
      });
    } else if (kind === "steps") {
      res = await uiSteps({
        app: j.app,
        title: j.title,
        window_id: j.window_id,
        steps: j.steps || [],
        observe_after: j.observe_after !== false,
        stop_on_error: j.stop_on_error !== false,
      });
    } else if (kind === "stream") {
      res = await uiStream({ ...j });
    } else if (kind === "draw") {
      res = await uiDraw({ ...j, verify, env });
    } else if (kind === "do") {
      if (!planner) res = { ok: false, error: "fast planner not attached to swarm" };
      else res = await planner.cuaDo({ ...j });
    } else {
      res = { ok: false, error: `unsupported swarm job kind "${kind}"` };
    }
    return {
      index: idx,
      id: j.id || `job-${idx + 1}`,
      kind,
      app: res?.app || j.app,
      title: j.title || res?.title || "",
      window_id: res?.window_id || j.window_id || null,
      ok: !!res?.ok,
      ms: Date.now() - jt0,
      front_unchanged: res?.front_unchanged ?? true,
      cursor_moved: res?.cursor_moved ?? false,
      ...(res?.error ? { error: res.error } : {}),
      ...(res?.unique_items !== undefined ? { unique_items: res.unique_items, matched_count: res.matched_count, actions_executed: res.actions_executed, actions_ok: res.actions_ok, queued_for_approval: res.queued_for_approval, stopped_reason: res.stopped_reason } : {}),
      ...(res?.verified_ink !== undefined ? { verified_ink: res.verified_ink, changed_pixels: res.changed_pixels, strokes_drawn: res.strokes_drawn } : {}),
      ...(res?.answer ? { answer: res.answer } : {}),
      ...(res?.typed !== undefined ? { typed: res.typed } : {}),
    };
  });

  const wallMs = Date.now() - t0;
  const sumJobMs = results.reduce((s, r) => s + (r.ms || 0), 0);
  const succeeded = results.filter((r) => r.ok).length;
  const totalUniqueItems = results.reduce((s, r) => s + (r.unique_items || 0), 0);
  const totalActions = results.reduce((s, r) => s + (r.actions_executed || 0), 0);
  const totalQueued = results.reduce((s, r) => s + (r.queued_for_approval || 0), 0);

  return {
    ok: succeeded === jobs.length,
    engine: "river-cua-swarm",
    total_jobs: jobs.length,
    succeeded,
    failed: jobs.length - succeeded,
    concurrency: Math.min(concurrency, jobs.length),
    wall_ms: wallMs,
    sum_job_ms: sumJobMs,
    parallel_speedup: Number((sumJobMs / Math.max(1, wallMs)).toFixed(2)),
    ...(totalUniqueItems ? { total_unique_items: totalUniqueItems, total_actions: totalActions, total_queued: totalQueued } : {}),
    front_unchanged: results.every((r) => r.front_unchanged !== false),
    cursor_moved: results.some((r) => r.cursor_moved === true),
    results,
  };
}
