// Tier routing & background focus-protection config loader (data-driven via ROUTE.md).
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { dataFile } from "./context.js";
import { norm } from "./effects.js";

export const routeFile = () => dataFile("ROUTE.md");

export function parseRoute(text, file = routeFile()) {
  const bad = (m) => { throw new Error(`${file}: ${m}`); };
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text || ""));
  if (!m) bad("missing YAML frontmatter");
  const fm = YAML.parse(m[1]) || {}, a = fm.ax || {};
  const n = (k, d, lo, hi) => { const x = Number(a[k] ?? d); if (!(x >= lo && x <= hi)) bad(`ax.${k} = ${a[k]} out of range ${lo}-${hi}`); return x; };
  const prompt = String(m[2] || "").replace(/^\s*#[^\n]*\n/, "").trim();
  const ax = {
    enabled: a.enabled !== false,
    model: a.model === undefined ? null : typeof a.model === "string" && a.model.trim() ? a.model.trim() : bad("ax.model must be a non-empty model name"),
    max_steps: n("max_steps", 8, 1, 30), max_ms: n("max_ms", 12_000, 1_000, 120_000),
    min_elements: n("min_elements", 6, 1, 100), max_elements: n("max_elements", 220, 20, 600), max_texts: n("max_texts", 40, 0, 120),
    max_batch: n("max_batch", 4, 1, 10),
  };
  if (ax.enabled && prompt.length < 40) bad("missing tier-2 planner instructions after frontmatter");
  const b = fm.background || {};
  const strict = b.strict === undefined ? "owner_active" : String(b.strict);
  if (!["always", "owner_active", "never"].includes(strict)) bad(`background.strict = ${b.strict}: must be always, owner_active, or never`);
  const oa = Number(b.owner_active_s ?? 20);
  if (!(oa >= 1 && oa <= 600)) bad(`background.owner_active_s = ${b.owner_active_s} out of range 1-600`);
  const L = fm.learning || {};
  const ln = (k, d, lo, hi) => { const x = Number(L[k] ?? d); if (!(x >= lo && x <= hi)) bad(`learning.${k} = ${L[k]} out of range ${lo}-${hi}`); return x; };
  const ut = L.untrusted_tools ?? [];
  if (!Array.isArray(ut) || ut.some((x) => typeof x !== "string" || !/^[a-z0-9_*]+$/i.test(x))) bad("learning.untrusted_tools must be a list of tool patterns");
  const learning = {
    archive_after_days: ln("archive_after_days", 90, 1, 3650), lesson_active_after: ln("lesson_active_after", 2, 1, 20),
    ask_lesson_approval: L.ask_lesson_approval !== false,
    flow_promote_runs: ln("flow_promote_runs", 3, 1, 20), flow_promote_values: ln("flow_promote_values", 2, 1, 10),
    flow_quarantine_misses: ln("flow_quarantine_misses", 2, 1, 20), correction_window_s: ln("correction_window_s", 45, 5, 600),
    untrusted_tools: ut.map(String),
    script_replay: L.script_replay === true, export_skills: L.export_skills !== false,
    flow_pick_prompt: String(L.flow_pick_prompt || "").trim(),
  };
  if (L.flow_model_pick === true && learning.flow_pick_prompt.length < 40) bad("learning.flow_pick_prompt: missing workflow selection prompt");
  learning.flow_model_pick = L.flow_model_pick !== false && learning.flow_pick_prompt.length >= 40;
  return { ax, prompt, background: { strict, owner_active_s: oa }, learning };
}
export function untrustedTool(name, list = routeData().learning.untrusted_tools) {
  const n = String(name || "");
  return list.some((p) => (p.endsWith("*") ? n.startsWith(p.slice(0, -1)) : n === p));
}
let cache = null;
export function routeData() {
  const f = routeFile(), mt = statSync(f).mtimeMs;
  if (!cache || cache.f !== f || cache.mt !== mt) {
    try { cache = { f, mt, d: parseRoute(readFileSync(f, "utf8"), f) }; }
    catch (err) { if (!cache || cache.f !== f) throw err; console.warn(`[route] ${err.message}: keeping previous config`); cache.mt = mt; }
  }
  return cache.d;
}
routeData();

const clip = (s, k) => { const x = String(s ?? "").replace(/\s+/g, " ").trim(); return x.length > k ? x.slice(0, k - 1) + "…" : x; };
const WORTH = /^AX(Button|MenuItem|MenuButton|CheckBox|RadioButton|PopUpButton|Link|Tab|DisclosureTriangle|Incrementor|ComboBox|TextField|TextArea|SearchField|Slider|Cell|Row|StaticText|Image|ValueIndicator|ColorWell|SegmentedControl)$/;
export function treeView(tree, cfg) {
  const els = (tree?.els || []).filter((e) => e.role !== "AXWindow" && (WORTH.test(e.role) || e.label || e.value || e.settable));
  const lines = els.slice(0, cfg.max_elements).map((e) => `[${e.i}] ${e.role.replace(/^AX/, "")}` + (e.subrole ? `/${String(e.subrole).replace(/^AX/, "")}` : "") +
    (e.label ? ` "${clip(e.label, 60)}"` : "") + (e.value && !/SecureTextField/.test(e.subrole || "") ? ` = "${clip(e.value, 80)}"` : "") +
    (e.settable ? " (editable)" : "") + (e.enabled === false ? " (disabled)" : ""));
  const texts = (tree?.texts || []).slice(0, cfg.max_texts).map((s) => clip(s, 100));
  return { n: els.length, lines, texts, more: Math.max(0, els.length - cfg.max_elements), title: clip(tree?.title || "", 80) };
}
export function axInput({ app, goal, view, history }) {
  return [`App: ${app}`, `Task: ${goal}`, view.title ? `Window: "${view.title}"` : null,
    `Elements (use the number in [ ] as i; numbers change after every action):`, ...view.lines,
    view.more ? `… ${view.more} more elements not shown` : null,
    view.texts.length ? `Text on the window: ${view.texts.map((s) => `"${s}"`).join(" · ")}` : null,
    history.length ? `Done so far:\n${history.map((h, k) => `${k + 1}. ${h.desc}${h.error ? ` → FAILED: ${h.error}` : " → ok"}`).join("\n")}` : "Done so far: nothing yet.",
  ].filter(Boolean).join("\n");
}
export const STEP_ACTIONS = ["press", "type", "key", "scroll"];
export const FINISH = ["continue", "done", "cannot"];
export const ACTIONS = [...STEP_ACTIONS, "done", "cannot"];
const nul = (t) => ({ type: [t, "null"] });
export const FLOW_PICK_FORMAT = { type: "json_schema", name: "flow_pick", strict: true, schema: { type: "object", additionalProperties: false,
  required: ["flow", "values"], properties: { flow: { type: ["string", "null"] },
    values: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "value"], properties: { name: { type: "string" }, value: { type: "string" } } } } } } };
export const AX_FORMAT = { type: "json_schema", name: "ax_turn", strict: true, schema: { type: "object", additionalProperties: false,
  required: ["actions", "finish", "evidence", "answer", "why"],
  properties: {
    actions: { type: "array", items: { type: "object", additionalProperties: false, required: ["action", "i", "text", "keys", "direction"],
      properties: { action: { type: "string", enum: STEP_ACTIONS }, i: nul("integer"), text: nul("string"), keys: nul("string"),
        direction: { type: ["string", "null"], enum: ["up", "down", null] } } } },
    finish: { type: "string", enum: FINISH }, evidence: nul("string"), answer: nul("string"), why: nul("string") } } };
export function normalizeTurn(raw, maxBatch = 4) {
  if (!raw || typeof raw !== "object") return null;
  const pick = (a) => ({ action: a.action, i: Number.isInteger(a.i) ? a.i : null, text: a.text ?? null, keys: a.keys ?? null, direction: a.direction ?? null });
  const tail = { evidence: raw.evidence ?? null, answer: raw.answer ?? null, why: raw.why ?? null };
  if (Array.isArray(raw.actions)) {
    if (!FINISH.includes(raw.finish) || raw.actions.some((a) => !a || !STEP_ACTIONS.includes(a.action))) return null;
    return { actions: raw.actions.slice(0, maxBatch).map(pick), finish: raw.finish, ...tail };
  }
  if (STEP_ACTIONS.includes(raw.action)) return { actions: [pick(raw)], finish: "continue", ...tail };
  if (raw.action === "done" || raw.action === "cannot") return { actions: [], finish: raw.action, ...tail };
  return null;
}

export function evidenceSeen(tree, evidence) {
  const e = norm(evidence);
  if (e.length < 2) return false;
  const hay = [tree?.title, ...(tree?.texts || []), ...(tree?.extra || []), ...(tree?.els || []).flatMap((x) => [x.label, x.value])].filter(Boolean).map(norm);
  return hay.some((h) => h.includes(e));
}
const describe = (a, el) => a.action === "press" ? `press [${a.i}] ${el?.role?.replace(/^AX/, "") || ""} "${clip(el?.label || el?.value || "", 40)}"`
  : a.action === "type" ? `type "${clip(a.text, 40)}" into [${a.i}]` : a.action === "key" ? `key ${a.keys}` : a.action === "scroll" ? `scroll ${a.direction || "down"}` : a.action;
export function effectQuery(a, el) {
  if (a.action === "press") return { op: "press", label: String(el?.label || "").trim(), role: el?.role || "", subrole: el?.subrole || "" };
  if (a.action === "type") return { op: "type", role: el?.role || "", subrole: el?.subrole || "", text: String(a.text ?? "") };
  if (a.action === "key") return { op: "key", keys: String(a.keys || "").split("+").map((k) => k.trim()).filter(Boolean) };
  return null;
}

export async function axTier({ app, goal, cfg, readTree, ask, gate, perform, now = Date.now }) {
  const t0 = now(), history = [], maxBatch = cfg.max_batch || 4;
  let steps = 0, turns = 0, badAnswers = 0, failures = 0, missedEvidence = 0;
  const up = (reason, detail = "") => ({ escalate: true, reason, detail, steps, turns, history, ms: now() - t0 });
  const fail = (desc, error) => { history.push({ desc, error }); failures++; };
  for (;;) {
    const tree = await readTree();
    if (!tree || tree.via !== "ax") return up("no_ax", "the window has no Accessibility tree");
    const view = treeView(tree, cfg);
    if (!turns && view.n < cfg.min_elements) return up("sparse", `${view.n} usable elements`);
    if (steps >= cfg.max_steps) return up("steps", `${steps} steps without finishing`);
    if (now() - t0 > cfg.max_ms) return up("time", `${now() - t0} ms`);
    turns++;
    const p = normalizeTurn(await ask({ app, goal, view, history }), maxBatch);
    if (!p) {
      if (++badAnswers >= 2) return up("bad_answer", "the model did not answer in the required JSON form twice");
      history.push({ desc: "(answer not understood)", error: "answer with the JSON form: actions, finish, evidence, answer, why" });
      continue;
    }
    if (p.finish === "cannot") return up("cannot", clip(p.why || "", 160));
    let broke = false;
    for (const a of p.actions) {
      if (steps >= cfg.max_steps) { broke = true; break; }
      const el = a.i !== null ? (tree.els || []).find((e) => e.i === a.i) : null;
      if ((a.action === "press" || a.action === "type") && !el) { fail(describe(a, el), `there is no element [${a.i}] in the latest list`); broke = true; break; }
      if (a.action === "key" && !a.keys) { fail("key", "keys missing"); broke = true; break; }
      const q = effectQuery(a, el);
      if (q) { const g = await gate(q); if (g?.blocked) { fail(describe(a, el), g.blocked); broke = true; break; } }
      const r = await perform(a, el, tree);
      steps++;
      history.push({ desc: r?.desc || describe(a, el), ...(r?.error ? { error: clip(r.error, 120) } : {}) });
      if (r?.error) { failures++; broke = true; break; }
      failures = 0;
    }
    if (failures >= 3) return up("errors", "3 failed actions");
    if (p.finish === "done" && !broke) {
      const again = await readTree();
      const seen = !!(p.evidence && evidenceSeen(again, p.evidence));
      if (seen || ++missedEvidence >= 2)
        return { done: true, verified: seen, answer: clip(p.answer || "", 300), evidence: p.evidence || null, steps, turns, history, ms: now() - t0 };
      history.push({ desc: "(said done)", error: `"${clip(p.evidence || "", 60)}" is not visible in the window — check and finish the task, or answer cannot` });
    }
  }
}
