// RIVER CUA 4.0 (P0) — Closed-Loop Self-Healing Critic (<0.5ms SCStream ROI diff + AX delta verify)
// Eliminates "blind 25-step failure loops" (like Freeform drawing 0 ink for 75s) by empirically checking
// whether the very first write/stroke/scroll actually changed pixels or AX state, and auto-escalating
// recovery strategies immediately on no-op!
import { createHash } from "node:crypto";
import { coreV2Ready, v2VerifyRoi } from "./core-v2.js";
import { axCall, axReady } from "./ax.js";

export function hashAxState(elements = [], texts = []) {
  const h = createHash("sha1");
  for (const e of (elements || []).slice(0, 250)) {
    h.update(`${e.role || ""}|${e.label || ""}|${e.value || ""};`);
  }
  for (const t of (texts || []).slice(0, 120)) {
    h.update(String(t || ""));
  }
  return h.digest("hex").slice(0, 16);
}

export async function captureBaseline({ pid, wid, roi = null, mode = "auto", keepStream = false } = {}) {
  const base = { at: Date.now(), mode, wid: Number(wid) || 0, pid: Number(pid) || 0, roi, roiReady: false, axHash: null };
  if ((mode === "visual" || mode === "auto") && base.wid && roi && await coreV2Ready()) {
    const r = await v2VerifyRoi({ wid: base.wid, roi, saveBaseline: true, keepStream }).catch(() => null);
    if (r?.ok) base.roiReady = true;
  }
  if ((mode === "ax" || (mode === "auto" && !base.roiReady)) && base.pid && await axReady()) {
    const r = await axCall("tree", { pid: base.pid, window_id: base.wid || undefined, max: 250 }, 3_000).catch(() => null);
    if (r?.ok) base.axHash = hashAxState(r.elements, r.texts);
  }
  return base;
}

export async function verifyChange(base, { settleMs = 90, minPixels = 5, threshold = 12, keepStream = false } = {}) {
  if (!base) return { verified: false, via: "none", error: "missing baseline" };
  if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));

  if (base.roiReady && base.wid && base.roi && await coreV2Ready()) {
    const diff = await v2VerifyRoi({
      wid: base.wid,
      roi: base.roi,
      saveBaseline: false,
      minPixels,
      threshold,
      keepStream,
    }).catch(() => null);
    if (diff?.ok) {
      return {
        verified: Boolean(diff.verified),
        via: "scstream_roi_diff",
        changed_pixels: diff.changed_pixels || 0,
        total_pixels: diff.total_pixels || 0,
        changed_ratio: diff.changed_ratio || 0,
        mean_delta_rgb: diff.mean_delta_rgb || 0,
        ms: diff.ms || 0,
      };
    }
  }

  if (base.axHash && base.pid && await axReady()) {
    const r = await axCall("tree", { pid: base.pid, window_id: base.wid || undefined, max: 250 }, 3_000).catch(() => null);
    if (r?.ok) {
      const afterHash = hashAxState(r.elements, r.texts);
      return {
        verified: afterHash !== base.axHash,
        via: "ax_tree_hash",
        before_hash: base.axHash,
        after_hash: afterHash,
      };
    }
  }

  return { verified: false, via: "unavailable", error: "neither SCStream ROI nor AX baseline available" };
}

// Execute a probe action with automatic Closed-Loop Self-Healing fallback strategies.
// strategies: [{ name, run: async () => res }, ...]
// Stops on the VERY FIRST strategy that produces verified pixel or AX change!
export async function runWithSelfHealing({ pid, wid, roi = null, mode = "visual", settleMs = 100, minPixels = 5, threshold = 12, strategies = [] } = {}) {
  const attempts = [];
  for (let i = 0; i < strategies.length; i++) {
    const strat = strategies[i];
    const base = await captureBaseline({ pid, wid, roi, mode });
    let execRes;
    try {
      execRes = await strat.run();
    } catch (e) {
      execRes = { ok: false, error: String(e?.message || e) };
    }
    const check = await verifyChange(base, { settleMs, minPixels, threshold, keepStream: false });
    attempts.push({ strategy: strat.name, exec_ok: !!execRes?.ok, error: execRes?.error || null, verify: check });
    if (execRes?.ok && check.verified) {
      return { ok: true, winning_strategy: strat.name, exec: execRes, verify: check, attempts };
    }
  }
  return {
    ok: false,
    winning_strategy: null,
    error: `Closed-loop critic: none of ${strategies.length} strategies produced verified change`,
    attempts,
  };
}
