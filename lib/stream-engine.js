// RIVER CUA 4.0 (P1) — Continuous "Scroll-the-Internet" Stream Engine (`uiStream`)
// High-speed background scroll + structured item extraction + automatic deduplication + continuous CRUD
// + built-in Batch Governance queue + CAPTCHA / anti-bot / end-of-feed / budget kill-switches!
// Zero LLM calls per scroll step: sweeps infinite-scroll feeds, comment threads, social timelines,
// and tables where curl/static crawlers fail — purely in the background with 0 focus steal.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runtimeFile } from "./context.js";
import { uiTarget, readWindowSurface, windowFrame, scrollStep, uiSteps, withStreamBatchContext, ensureOpaqueChecked } from "./ui-driver.js";
import { ensureWindowStream, releaseWindowStream, coreV2Ready } from "./core-v2.js";
import { getBgInputProfile, isOpaqueSurface } from "./polite-hid.js";
import { hashAxState } from "./closed-loop-critic.js";
import { isAndroidTarget, androidStream } from "./android-adb.js";
import { isWindowsTarget, windowsStream } from "./windows-cua.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
const fold = (s) => norm(s).toLowerCase();

// Non-negotiable safety kill-switch: NEVER attempt to bypass CAPTCHA or anti-bot verification gates!
export const CAPTCHA_GATE_RE = /(?<![\p{L}\p{N}_])(captcha|recaptcha|hcaptcha|cloudflare\s+turnstile|verify\s+you\s+are\s+human|are\s+you\s+a\s+robot|unusual\s+traffic|too\s+many\s+requests|access\s+temporarily\s+blocked|xác\s+minh\s+bạn\s+là\s+người|bảo\s+vệ\s+chống\s+bot|tạm\s+khóa\s+tài\s+khoản)(?![\p{L}\p{N}_])/iu;

function queuePath() {
  return runtimeFile("cua/batch-queue.json");
}

function loadQueue() {
  const f = queuePath();
  if (!existsSync(f)) return { version: 1, items: [] };
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    return { version: 1, items: Array.isArray(j?.items) ? j.items : [] };
  } catch {
    return { version: 1, items: [] };
  }
}

function saveQueue(q) {
  const f = queuePath();
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify({ version: 1, items: (q.items || []).slice(0, 500) }, null, 2));
  renameSync(tmp, f);
}

export function listBatchQueue({ status = null, app = null } = {}) {
  const q = loadQueue();
  return q.items.filter((it) =>
    (!status || it.status === status) &&
    (!app || fold(it.app) === fold(app))
  );
}

export function enqueueBatchItem(entry) {
  const q = loadQueue();
  if (q.items.some((x) => x.dedupe_key === entry.dedupe_key && x.status === "pending")) return null;
  const item = {
    id: `bq-${randomUUID().slice(0, 8)}`,
    status: "pending",
    created_at: new Date().toISOString(),
    ...entry,
  };
  q.items.unshift(item);
  saveQueue(q);
  return item;
}

export function clearBatchQueue({ app = null, status = null } = {}) {
  if (!app && !status) { saveQueue({ version: 1, items: [] }); return; }
  const q = loadQueue();
  q.items = q.items.filter((it) => {
    const appHit = !app || fold(it.app) === fold(app);
    const stHit = !status || it.status === status;
    return !(appHit && stHit);
  });
  saveQueue(q);
}

// Group compact AX elements into structured feed/comment/row records with spatial viewport awareness.
export function extractStructuredItems(elements = [], { itemPattern = null, winFrame = null, onlyVisible = false } = {}) {
  const patRe = itemPattern ? (itemPattern instanceof RegExp ? itemPattern : new RegExp(String(itemPattern), "i")) : null;
  const isVis = (el) => {
    if (!onlyVisible || !winFrame || !el?.frame) return true;
    const cy = el.frame.y + el.frame.h / 2;
    return cy >= winFrame.y + 10 && cy <= winFrame.y + winFrame.h + 40 && el.frame.w > 0 && el.frame.h > 0;
  };

  // Strategy 1: Cards / Rows with labeled AXGroup / AXHeading / AXRow / AXCell anchors
  const anchors = [];
  for (let i = 0; i < elements.length; i++) {
    const e = elements[i];
    if (!isVis(e)) continue;
    const lbl = norm(e.label || "");
    const val = norm(e.value || "");
    const txt = lbl || val;
    if (!txt || txt.length < 3) continue;
    if (patRe) {
      if ((e.role === "AXGroup" || e.role === "AXHeading" || e.role === "AXRow" || e.role === "AXStaticText") && patRe.test(txt)) {
        anchors.push({ idx: i, e, title: txt });
      }
    } else if (
      (e.role === "AXGroup" && lbl.length >= 6 && !/^(channels|feed|toolbar|sidebar|navigation|header|footer)$/i.test(lbl)) ||
      (e.role === "AXHeading" && txt.length >= 4) ||
      (e.role === "AXRow" && txt.length >= 6)
    ) {
      anchors.push({ idx: i, e, title: txt });
    }
  }

  // Deduplicate anchors that refer to the exact same card (e.g., AXGroup + its child AXHeading with identical title)
  const uniqueAnchors = [];
  for (const a of anchors) {
    const prev = uniqueAnchors[uniqueAnchors.length - 1];
    if (prev && fold(prev.title) === fold(a.title) && a.idx - prev.idx <= 6) continue;
    uniqueAnchors.push(a);
  }

  const records = [];
  for (let k = 0; k < uniqueAnchors.length; k++) {
    const cur = uniqueAnchors[k];
    const nextIdx = k + 1 < uniqueAnchors.length ? uniqueAnchors[k + 1].idx : Math.min(elements.length, cur.idx + 14);
    const slice = elements.slice(cur.idx, nextIdx);
    const texts = [];
    const buttons = [];
    for (const s of slice) {
      const sv = norm(s.value || "");
      const sl = norm(s.label || "");
      if (s.role === "AXStaticText" && sv && !texts.includes(sv) && fold(sv) !== fold(cur.title)) texts.push(sv);
      if (s.role === "AXButton" && sl && !buttons.includes(sl)) buttons.push(sl);
    }
    const fullText = [cur.title, ...texts].join(" | ");
    const idHash = createHash("sha1").update(fold(cur.title)).digest("hex").slice(0, 12);
    // Short stable anchor token for `near` / `scroll_until` (e.g. "Post #19" or first 40 chars of title)
    const tagMatch = /^([A-Za-zÀ-ỹ]+\s*#\d+|#\d+)/.exec(cur.title);
    const anchor = tagMatch ? tagMatch[1] : cur.title.slice(0, 48);
    records.push({
      id_hash: idHash,
      anchor,
      title: cur.title.slice(0, 160),
      body: texts.join(" · ").slice(0, 320),
      full_text: fullText.slice(0, 480),
      buttons: buttons.slice(0, 8),
      frame: cur.e.frame || null,
    });
  }

  // Fallback Strategy 2: flat text list (AXStaticText OR Vision OCR AXOCRText on opaque/remote/mobile surfaces!)
  if (!records.length) {
    for (const e of elements) {
      if (!isVis(e)) continue;
      if (e.role !== "AXStaticText" && e.role !== "AXOCRText") continue;
      const v = norm(e.value || e.label || "");
      const minLen = e.role === "AXOCRText" ? 3 : 12;
      if (v.length < minLen) continue;
      if (patRe && !patRe.test(v)) continue;
      const idHash = createHash("sha1").update(fold(v)).digest("hex").slice(0, 12);
      records.push({
        id_hash: idHash, anchor: v.slice(0, 48), title: v.slice(0, 160), body: "", full_text: v.slice(0, 480),
        buttons: [], frame: e.frame || null,
        ...(e.rx !== undefined ? { rx: e.rx, ry: e.ry, cx: e.cx, cy: e.cy } : {}),
      });
    }
  }
  return records;
}

function matchesFilter(item, filter) {
  if (!filter) return true;
  const hay = fold(`${item.title} ${item.body} ${item.full_text}`);
  if (typeof filter === "string") return hay.includes(fold(filter));
  if (Array.isArray(filter)) return filter.some((kw) => hay.includes(fold(kw)));
  if (typeof filter === "object") {
    if (filter.exclude) {
      const ex = Array.isArray(filter.exclude) ? filter.exclude : [filter.exclude];
      if (ex.some((kw) => hay.includes(fold(kw)))) return false;
    }
    if (filter.regex) {
      try { if (!new RegExp(filter.regex, "i").test(`${item.title} ${item.body}`)) return false; } catch {}
    }
    if (filter.include) {
      const inc = Array.isArray(filter.include) ? filter.include : [filter.include];
      if (!inc.some((kw) => hay.includes(fold(kw)))) return false;
    }
    return true;
  }
  return true;
}

function renderTemplate(tpl, item, idx) {
  return String(tpl || "")
    .replace(/\{title\}/gi, item.title || "")
    .replace(/\{anchor\}/gi, item.anchor || "")
    .replace(/\{body\}/gi, item.body || "")
    .replace(/\{index\}/gi, String(idx + 1));
}

function instantiateCrudSteps(rawSteps, item, idx) {
  const walk = (node) => {
    if (typeof node === "string") return renderTemplate(node, item, idx);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  return walk(rawSteps);
}

// Cross-frame overlap & truncated-sentence deduplicator:
// Handles reviews/comments cut across two scroll screens (e.g. top/bottom edge truncation in OCR/mobile lists).
// Returns { action: "add" | "upgrade" | "skip", existingKey? }
function tokenizeWords(s) {
  return fold(s).split(/[^a-z0-9à-ỹ]+/iu).filter((w) => w.length >= 2);
}

export function classifyOverlapDuplicate(seenMap, candidateText, { recentWindow = 24 } = {}) {
  const candFold = fold(candidateText);
  if (!candFold) return { action: "skip" };
  const exactHash = createHash("sha1").update(candFold).digest("hex").slice(0, 12);
  if (seenMap.has(exactHash)) return { action: "skip", existingKey: exactHash };

  const candWords = tokenizeWords(candFold);
  const recentEntries = [...seenMap.entries()].slice(-recentWindow);
  for (const [key, prev] of recentEntries) {
    const prevFold = fold(prev.full_text || prev.title || "");
    if (!prevFold) continue;
    // 1. Substring containment (e.g., 1-line truncated edge fragment of a full 3-line block seen on adjacent frame!)
    if (candFold.length >= 14 && prevFold.includes(candFold)) {
      return { action: "skip", existingKey: key };
    }
    if (prevFold.length >= 14 && candFold.includes(prevFold)) {
      return { action: "upgrade", existingKey: key, newHash: exactHash };
    }
    // 2. High token Jaccard overlap (>= 0.72) for minor OCR diacritic/whitespace drift on the exact same comment!
    if (candWords.length >= 5) {
      const prevWords = tokenizeWords(prevFold);
      if (prevWords.length >= 5) {
        const prevSet = new Set(prevWords);
        let inter = 0;
        for (const w of candWords) if (prevSet.has(w)) inter++;
        const union = prevSet.size + candWords.length - inter;
        if (union > 0 && (inter / union) >= 0.72) {
          return candFold.length > prevFold.length
            ? { action: "upgrade", existingKey: key, newHash: exactHash }
            : { action: "skip", existingKey: key };
        }
      }
    }
  }
  return { action: "add", newHash: exactHash };
}

export async function uiStream({
  app,
  title,
  window_id,
  direction = "down",
  max_scrolls = 20,
  max_items = 80,
  amount = 6,
  scroll_pixels = null,
  scroll_rx = 0.5,
  scroll_ry = 0.56,
  pace_ms = 75,
  timeout_ms = 45_000,
  roi = null,
  ocr = false,
  group_blocks,
  accurate = true,
  languages,
  stop_on_text = null,
  stop_on_regex = null,
  hold_lease = true,
  item_pattern = null,
  match = null,
  crud = null,
  only_visible_extract = false,
  confirm = false,
} = {}) {
  if (isAndroidTarget(app)) {
    return androidStream({
      app, direction, max_scrolls, max_items, amount, scroll_pixels, pace_ms, timeout_ms,
      roi, ocr, group_blocks: group_blocks !== false, languages, stop_on_text, stop_on_regex, item_pattern, match,
    });
  }
  if (isWindowsTarget(app)) {
    return windowsStream({
      app, title, window_id, direction, max_scrolls, max_items, amount, pace_ms, timeout_ms,
      roi, ocr, group_blocks: group_blocks !== false, languages, stop_on_text, stop_on_regex,
    });
  }

  const t0 = Date.now();
  const t = await uiTarget(app, { reuse: false, title, window_id });
  if (t.error) return { ok: false, error: t.error, ms: Date.now() - t0 };
  await ensureOpaqueChecked(t);

  const winF = await windowFrame(t.pid, t.windowId).catch(() => null);
  const hasRoi = Array.isArray(roi) && roi.length === 4;
  const wantBlocks = group_blocks !== undefined ? !!group_blocks : (hasRoi || !!ocr || isOpaqueSurface(t.bundleId));
  const scrollLimit = Math.max(0, Math.min(200, Number(max_scrolls) ?? 20));
  const itemLimit = Math.max(1, Math.min(2000, Number(max_items) || 80));
  const scrollAmt = Math.max(1, Math.min(40, Number(amount) || 6));
  const pace = Math.max(25, Math.min(3000, Number(pace_ms) || 75));
  const hardTimeout = Math.max(2000, Math.min(180_000, Number(timeout_ms) || 45_000));
  const stopTexts = (Array.isArray(stop_on_text) ? stop_on_text : (stop_on_text ? [stop_on_text] : [])).map((s) => fold(s)).filter(Boolean);
  let stopRe = null;
  if (stop_on_regex) { try { stopRe = new RegExp(String(stop_on_regex), "i"); } catch {} }

  const seen = new Map();       // id_hash -> item
  const matched = [];
  const actedHashes = new Set();
  const actionsExecuted = [];
  const queuedItems = [];
  let scrollsDone = 0;
  let staleScrolls = 0;
  let lastHash = "";
  let stoppedReason = "max_scrolls";
  let matchedStopText = null;
  let captchaDetected = false;
  let lastActionAt = 0;
  let scStreamPinned = false;

  const crudMode = crud?.mode || "extract";
  const maxActions = Math.max(1, Math.min(100, Number(crud?.max_actions) || 10));
  const minActionGapMs = Math.max(0, Math.min(10_000, Number(crud?.min_action_gap_ms) || 120));
  const approvalMode = crud?.approval_mode || (crudMode === "reply" && !confirm ? "queue" : "auto_safe");

  const runCrudForItem = async (item) => {
    if (!crud || crudMode === "extract") return;
    if (actedHashes.has(item.id_hash)) return;
    if (actionsExecuted.length + queuedItems.length >= maxActions) return;

    const actionIdx = actionsExecuted.length + queuedItems.length;
    const replyText = crud.reply_text ? renderTemplate(crud.reply_text, item, actionIdx) : "";

    let steps = null;
    if (crudMode === "steps" && Array.isArray(crud.steps)) {
      steps = instantiateCrudSteps(crud.steps, item, actionIdx);
    } else if (crudMode === "react") {
      const btnLabel = renderTemplate(crud.label || "Like", item, actionIdx);
      steps = [{ click: { label: btnLabel, role: "button", near: item.anchor } }];
    } else if (crudMode === "reply") {
      const openBtn = renderTemplate(crud.open_label || "Reply", item, actionIdx);
      const sendBtn = renderTemplate(crud.send_label || "Send Reply", item, actionIdx);
      steps = [
        { click: { label: openBtn, role: "button", near: item.anchor } },
        { wait_for: { role: "textarea", timeout_ms: 1500 } },
        { type: { role: "textarea", near: item.anchor, text: replyText, replace: true } },
        { click: { label: sendBtn, role: "button", near: item.anchor } },
      ];
    }
    if (!steps?.length) return;

    if (approvalMode === "queue") {
      actedHashes.add(item.id_hash);
      const qEntry = enqueueBatchItem({
        dedupe_key: `${fold(t.name)}:${t.windowId}:${item.id_hash}:${crudMode}`,
        app: t.name,
        title: t.winTitle || title || "",
        window_id: t.windowId,
        item_hash: item.id_hash,
        anchor: item.anchor,
        item_title: item.title,
        crud_mode: crudMode,
        drafted_text: replyText || null,
        steps,
      });
      if (qEntry) queuedItems.push(qEntry);
      return;
    }

    const waitGap = minActionGapMs - (Date.now() - lastActionAt);
    if (waitGap > 0) await sleep(waitGap);

    const res = await uiSteps({ app: t.name, title: t.winTitle || title, window_id: t.windowId, steps, observe_after: false });
    lastActionAt = Date.now();
    actedHashes.add(item.id_hash);
    actionsExecuted.push({
      item_hash: item.id_hash,
      anchor: item.anchor,
      crud_mode: crudMode,
      ok: !!res?.ok,
      needs_owner: !!res?.needs_owner,
      error: res?.error || null,
    });
  };

  // Pin zero-copy SCStream on opaque/OCR streams so every OCR pass grabs CVPixelBuffer in ~2ms instead of spawning capture IPC!
  const expectOcr = !!(ocr || hasRoi || isOpaqueSurface(t.bundleId));
  if (expectOcr && t.windowId && await coreV2Ready()) {
    const st = await ensureWindowStream(t.windowId, { fps: 30, scale: 2.0, pin: "stream" }).catch(() => null);
    scStreamPinned = !!st?.ok;
  }

  let scrollLane = getBgInputProfile(t.bundleId) === "bg_rejected" ? "polite_hid_wheel" : "bg";
  let surfaceMode = expectOcr ? "ocr" : "ax";
  const scrollOpts = {
    pixels: scroll_pixels || (expectOcr ? Math.max(320, scrollAmt * 60) : null),
    rx: scroll_rx,
    ry: scroll_ry,
  };

  const runLoop = async () => {
    for (let step = 0; step <= scrollLimit; step++) {
      if (Date.now() - t0 >= hardTimeout) { stoppedReason = "timeout"; break; }

      const tr = await readWindowSurface(t, {
        max_elements: 550,
        limit: 200,
        ocr: !!(ocr || hasRoi),
        roi: hasRoi ? roi : null,
        group_blocks: wantBlocks,
        include_icons: false,
        accurate,
        languages,
      });
      if (!tr?.snap?.list?.length && !tr?.snap?.blocks?.length) {
        if (step === 0) return { ok: false, error: `could not read AX or Vision OCR surface of ${t.name} (window ${t.windowId})`, ms: Date.now() - t0 };
        break;
      }
      surfaceMode = tr.snap.via || "ax";

      // If surface turned out to be OCR and we haven't pinned SCStream yet, pin it now for all remaining screens!
      if (surfaceMode === "ocr" && !scStreamPinned && t.windowId && await coreV2Ready()) {
        const st = await ensureWindowStream(t.windowId, { fps: 30, scale: 2.0, pin: "stream" }).catch(() => null);
        scStreamPinned = !!st?.ok;
      }

      // Non-negotiable CAPTCHA / anti-bot gate detector
      const allTexts = (tr.snap.texts || []).join(" ") + " " + tr.snap.list.map((e) => `${e.label || ""} ${e.value || ""}`).join(" ");
      if (CAPTCHA_GATE_RE.test(allTexts)) {
        captchaDetected = true;
        stoppedReason = "captcha_or_gate";
        break;
      }

      const frameHash = hashAxState(tr.snap.list, tr.snap.texts);
      let items;
      if (surfaceMode === "ocr" && wantBlocks && Array.isArray(tr.snap.blocks) && tr.snap.blocks.length) {
        let patRe = null;
        if (item_pattern) { try { patRe = new RegExp(String(item_pattern), "i"); } catch {} }
        items = tr.snap.blocks
          .map((b) => {
            const txt = norm(b.text || "");
            if (txt.length < 3) return null;
            if (patRe && !patRe.test(txt)) return null;
            return {
              id_hash: createHash("sha1").update(fold(txt)).digest("hex").slice(0, 12),
              anchor: txt.slice(0, 48),
              title: txt.slice(0, 160),
              body: b.line_count > 1 ? txt.slice(160, 560) : "",
              full_text: txt.slice(0, 640),
              lines: b.lines || [txt],
              line_count: b.line_count || 1,
              buttons: [],
              frame: b.frame || null,
              rx: b.rx,
              ry: b.ry,
              cx: b.cx,
              cy: b.cy,
              conf: b.conf,
            };
          })
          .filter(Boolean);
      } else {
        items = extractStructuredItems(tr.snap.list, {
          itemPattern: item_pattern,
          winFrame: winF,
          onlyVisible: Boolean(only_visible_extract),
        });
      }

      let newCount = 0;
      for (const it of items) {
        const hay = it.full_text || it.title || "";
        const hayFold = fold(hay);
        if (stopTexts.some((st) => hayFold.includes(st)) || (stopRe && stopRe.test(hay))) {
          stoppedReason = "stop_condition";
          matchedStopText = hay.slice(0, 140);
        }
        const dedupe = classifyOverlapDuplicate(seen, hay);
        if (dedupe.action === "upgrade" && dedupe.existingKey) {
          const prev = seen.get(dedupe.existingKey);
          seen.delete(dedupe.existingKey);
          seen.set(dedupe.newHash, { ...prev, ...it, id_hash: dedupe.newHash, seen_at_scroll: prev?.seen_at_scroll ?? scrollsDone });
        } else if (dedupe.action === "add") {
          seen.set(dedupe.newHash, { ...it, id_hash: dedupe.newHash, seen_at_scroll: scrollsDone });
          newCount++;
          if (matchesFilter(it, match)) {
            matched.push(it);
            await runCrudForItem(it);
          }
          if (seen.size >= itemLimit) { stoppedReason = "max_items"; break; }
        }
        if (stoppedReason === "stop_condition") break;
      }

      if (stoppedReason === "max_items" || stoppedReason === "stop_condition") break;
      if (crud && crudMode !== "extract" && (actionsExecuted.length + queuedItems.length) >= maxActions && crud.stop_on_max_actions) {
        stoppedReason = "max_actions";
        break;
      }

      if (step > 0 && newCount === 0 && frameHash === lastHash) {
        // Empirical escalation: on opaque OCR surfaces, if bg scroll produced zero text movement, switch cleanly to Polite HID smooth trackpad wheel!
        if (surfaceMode === "ocr" && scrollLane === "bg") {
          scrollLane = "polite_hid_wheel";
          staleScrolls = 0;
        } else {
          staleScrolls++;
          if (staleScrolls >= 3) { stoppedReason = "end_of_feed"; break; }
        }
      } else {
        staleScrolls = 0;
      }
      lastHash = frameHash;

      if (step === scrollLimit) break;
      const sr = await scrollStep(t, scrollLane, direction, scrollAmt, scrollOpts).catch((e) => ({ error: String(e?.message || e) }));
      if (sr?.owner_active || sr?.polite_hid_deferred || sr?.user_interrupted) {
        stoppedReason = sr.user_interrupted ? "user_interrupted" : "owner_active";
        break;
      }
      if (sr?.error && scrollLane === "bg") {
        await scrollStep(t, "keys", direction, Math.min(6, scrollAmt)).catch(() => {});
      }
      scrollsDone++;
      await sleep(surfaceMode === "ocr" ? Math.max(pace, 180) : pace);
    }
    return null;
  };

  let earlyErr = null;
  try {
    earlyErr = hold_lease !== false
      ? await withStreamBatchContext(() => runLoop())
      : await runLoop();
  } finally {
    if (scStreamPinned && t.windowId) {
      await releaseWindowStream(t.windowId, { unpin: "stream", immediate: true }).catch(() => {});
    }
  }
  if (earlyErr) return earlyErr;

  const totalMs = Date.now() - t0;
  return {
    ok: !captchaDetected && stoppedReason !== "user_interrupted" && stoppedReason !== "owner_active",
    engine: "river-cua-stream",
    surface: surfaceMode,
    scroll_lane: scrollLane,
    scstream_pinned: scStreamPinned,
    ...(hasRoi ? { roi } : {}),
    group_blocks: wantBlocks,
    app: t.name,
    title: t.winTitle || title || "",
    window_id: t.windowId,
    stopped_reason: stoppedReason,
    ...(matchedStopText ? { matched_stop_text: matchedStopText } : {}),
    captcha_detected: captchaDetected,
    ...(captchaDetected ? { needs_owner: true, error: "CAPTCHA or anti-bot verification detected — stopped safely for user to handle manually." } : {}),
    scrolls: scrollsDone,
    unique_items: seen.size,
    matched_count: matched.length,
    actions_executed: actionsExecuted.length,
    actions_ok: actionsExecuted.filter((a) => a.ok).length,
    queued_for_approval: queuedItems.length,
    ms: totalMs,
    avg_step_ms: scrollsDone > 0 ? Math.round(totalMs / (scrollsDone + 1)) : totalMs,
    items: [...seen.values()].slice(0, 200),
    matched: matched.slice(0, 80),
    actions: actionsExecuted,
    queued: queuedItems,
    front_unchanged: true,
    cursor_moved: false,
  };
}
