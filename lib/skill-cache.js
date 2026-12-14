// RIVER CUA — System 1: Auto-Compiled Parameterized Skill Cache (<1s execution, 0 LLM tokens).
// Parameters are extracted ONLY from the user's goal text (never from untrusted screen content),
// and every replayed write step still passes through the consequence gate.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runtimeFile } from "./context.js";

const MAX_SKILLS = 300;
const QUARANTINE_FAILS = 2;

const nfc = (s) => String(s ?? "").normalize("NFC");
const fold = (s) => nfc(s).toLowerCase().replace(/\s+/g, " ").trim();
const foldApp = (s) => fold(s).replace(/\.app$/, "");
const escRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function storePath() {
  return runtimeFile("cua/skills-v2.json");
}

function loadStore() {
  const f = storePath();
  if (!existsSync(f)) return { version: 2, skills: [] };
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    return { version: 2, skills: Array.isArray(j?.skills) ? j.skills : [] };
  } catch {
    return { version: 2, skills: [] };
  }
}

function saveStore(store) {
  const f = storePath();
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify({ version: 2, skills: store.skills.slice(0, MAX_SKILLS) }, null, 2));
  renameSync(tmp, f);
}

// Collect strings used in steps (typed texts, target labels, wait_for texts, near/scroll anchors, digit runs in labels arrays)
function collectStepLiterals(steps = []) {
  const lits = new Set();
  const anchors = new Set();
  const digitRuns = new Set();
  const scan = (node, inScroll = false) => {
    if (!node) return;
    if (Array.isArray(node)) {
      // Detect contiguous digit strings in a labels array, e.g. ["2","4","7"] -> "247"
      let run = "";
      for (const item of node) {
        if (typeof item === "string" && /^[0-9.]$/.test(item)) {
          run += item;
        } else {
          if (run.length >= 1) digitRuns.add(run);
          run = "";
          scan(item, inScroll);
        }
      }
      if (run.length >= 1) digitRuns.add(run);
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === "string" && ["text", "label", "name", "title", "click", "type", "wait_for", "near", "near_text", "scroll_until"].includes(k)) {
          if (v.length >= 1 && v.length <= 400) {
            const nv = nfc(v);
            lits.add(nv);
            if (k === "near" || k === "near_text" || k === "scroll_until" || (inScroll && (k === "text" || k === "label"))) {
              anchors.add(nv);
            }
          }
          for (const line of nfc(v).split(/\r?\n/)) {
            const t = line.trim();
            if (t.length >= 2) lits.add(t);
          }
        } else {
          scan(v, inScroll || k === "scroll_until");
        }
      }
    }
  };
  scan(steps, false);
  return { lits: [...lits], anchors: [...anchors], digitRuns: [...digitRuns] };
}

// Extract parameter values present BOTH in goal and in executed steps (strictly goal-sourced).
function extractGoalParams(goal, steps) {
  const g = nfc(goal);
  const { lits, anchors, digitRuns } = collectStepLiterals(steps);
  const candidates = [];
  const seen = new Set();

  const addCand = (val, kind, priority = 1) => {
    const v = nfc(val).trim();
    if (!v || seen.has(v)) return;
    if (!g.includes(v)) return;
    seen.add(v);
    candidates.push({ value: v, kind, priority });
  };

  // 0. Shared scroll/near anchors (e.g. "Post #21") & channel/tag identifiers (e.g. "#engineering") appearing in BOTH goal & steps
  for (const a of [...anchors].sort((a, b) => b.length - a.length)) {
    if (a.length >= 2 && g.includes(a)) addCand(a, "string", 3);
  }
  for (const l of [...lits].sort((a, b) => b.length - a.length)) {
    if (/^#[a-z0-9_-]{2,}$/i.test(l) && g.includes(l)) addCand(l, "string", 3);
  }

  // 1. Quoted phrases in goal that actually appear in step literals
  for (const m of g.matchAll(/["“«]([^"”»]{1,300})["”»]/g)) {
    const q = m[1].trim();
    if (!q || !lits.some((l) => l.includes(q))) continue;
    // Skip whole UI chrome wrappers when a higher-priority shared anchor (e.g. "Post #21") already sits inside this quoted phrase!
    if (candidates.some((c) => c.priority === 3 && q !== c.value && q.includes(c.value))) continue;
    addCand(q, "string", 2);
  }
  // 2. Direct step literals (longest first) appearing verbatim in goal (min 2 chars, avoid tiny English stop words)
  const STOP = new Set(["on", "in", "to", "of", "at", "by", "or", "is", "as", "an", "do", "ok", "no", "up", "go"]);
  for (const l of [...lits].sort((a, b) => b.length - a.length)) {
    if (l.length >= 2 && !STOP.has(l.toLowerCase()) && g.includes(l)) {
      if (candidates.some((c) => c.priority === 3 && l !== c.value && l.includes(c.value))) continue;
      const quotedInGoal = new RegExp(`["“«']${escRx(l)}["”»']`).test(g);
      const isTypedValue = steps.some((st) => {
        const t = typeof st?.type === "string" ? st.type : (st?.type?.text ?? st?.text);
        return typeof t === "string" && nfc(t).includes(l);
      });
      if (quotedInGoal || isTypedValue) addCand(l, "string", 1);
    }
  }
  // 3. Digit runs clicked as button sequences (e.g. Calculator "247", "18") appearing as whole numbers in goal
  for (const num of [...digitRuns].sort((a, b) => b.length - a.length)) {
    if (new RegExp(`(?<![0-9.])${escRx(num)}(?![0-9]|\\.[0-9])`).test(g)) {
      addCand(num, "digits", 2);
    }
  }

  // Resolve overlaps by actual character spans in goal (NOT global value substring, so distinct slots keep distinct params!)
  candidates.sort((a, b) => b.priority - a.priority || b.value.length - a.value.length);
  const chosen = [];
  const usedSpans = [];
  const findSpans = (val, kind) => {
    const spans = [];
    const rx = kind === "digits"
      ? new RegExp(`(?<![0-9.])${escRx(val)}(?![0-9]|\\.[0-9])`, "g")
      : new RegExp(escRx(val), "g");
    for (const m of g.matchAll(rx)) spans.push([m.index, m.index + m[0].length]);
    return spans;
  };
  for (const c of candidates) {
    const spans = findSpans(c.value, c.kind);
    if (!spans.length) continue;
    const freeSpans = spans.filter(([s, e]) => !usedSpans.some(([us, ue]) => s < ue && e > us));
    if (!freeSpans.length) continue;
    chosen.push({ ...c, firstPos: freeSpans[0][0] });
    usedSpans.push(...freeSpans);
  }
  // Order parameters by first appearance in goal -> p1, p2, ...
  chosen.sort((a, b) => a.firstPos - b.firstPos);
  return chosen.map((c, idx) => ({ name: `p${idx + 1}`, value: c.value, kind: c.kind }));
}

function replaceDigitsInLabels(arr, params) {
  const digitParams = params.filter((p) => p.kind === "digits");
  if (!digitParams.length) return arr;
  const out = [];
  let i = 0;
  while (i < arr.length) {
    if (typeof arr[i] === "string" && /^[0-9.]$/.test(arr[i])) {
      let j = i;
      let run = "";
      while (j < arr.length && typeof arr[j] === "string" && /^[0-9.]$/.test(arr[j])) {
        run += arr[j];
        j++;
      }
      const hit = digitParams.find((p) => p.value === run);
      if (hit) out.push(`{...${hit.name}}`);
      else for (let k = i; k < j; k++) out.push(arr[k]);
      i = j;
    } else {
      out.push(arr[i]);
      i++;
    }
  }
  return out;
}

function parameterizeValue(node, params, parentKey = "") {
  if (typeof node === "string") {
    let s = nfc(node);
    for (const p of [...params].sort((a, b) => b.value.length - a.value.length)) {
      if (p.kind === "string" && s.includes(p.value)) {
        s = s.split(p.value).join(`{${p.name}}`);
      }
    }
    return s;
  }
  if (Array.isArray(node)) {
    const mapped = node.map((x) => parameterizeValue(x, params));
    return (parentKey === "labels" || parentKey === "click") ? replaceDigitsInLabels(mapped, params) : mapped;
  }
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = parameterizeValue(v, params, k);
    }
    return out;
  }
  return node;
}

// Compile a verified multi-step run into a reusable parameterized System 1 skill.
export function compileSkill({ app, title = null, bundle = null, goal, steps, verify = null, last_ms = null } = {}) {
  if (!app || !goal || !Array.isArray(steps) || !steps.length) return null;
  // Never compile brittle numeric element_index steps into System 1 (they break when DOM/UI shifts)
  if (/"element_index"\s*:|\{"click"\s*:\s*\d+\}/.test(JSON.stringify(steps))) return null;
  const g = nfc(goal).trim();
  const params = extractGoalParams(g, steps);

  // Build parameterized goal template
  let template = g;
  for (const p of [...params].sort((a, b) => b.value.length - a.value.length)) {
    if (p.kind === "digits") {
      template = template.replace(new RegExp(`(?<![0-9.])${escRx(p.value)}(?![0-9]|\\.[0-9])`, "g"), `{${p.name}}`);
    } else {
      template = template.split(p.value).join(`{${p.name}}`);
    }
  }
  const paramSteps = parameterizeValue(steps, params);
  const paramTitle = title ? parameterizeValue(String(title), params) : null;
  const id = `sk-${createHash("sha1").update(`${foldApp(app)}|${fold(template)}`).digest("hex").slice(0, 12)}`;
  const now = new Date().toISOString();
  return {
    id,
    app: String(app),
    title: paramTitle,
    bundle: bundle || null,
    template,
    params: params.map((p) => ({ name: p.name, kind: p.kind })),
    steps: paramSteps,
    verify: verify || null,
    ok_count: 1,
    fail_count: 0,
    last_ms: last_ms || null,
    created_at: now,
    updated_at: now,
  };
}

export function upsertSkill(skill) {
  if (!skill?.id) return null;
  const store = loadStore();
  const idx = store.skills.findIndex((s) => s.id === skill.id);
  if (idx >= 0) {
    const prev = store.skills[idx];
    store.skills[idx] = {
      ...prev,
      ...skill,
      ok_count: (prev.ok_count || 0) + 1,
      fail_count: 0,
      created_at: prev.created_at || skill.created_at,
      updated_at: new Date().toISOString(),
    };
  } else {
    store.skills.unshift(skill);
  }
  saveStore(store);
  return store.skills[idx >= 0 ? idx : 0];
}

export function recordSkillOutcome(id, ok, ms = null) {
  if (!id) return;
  const store = loadStore();
  const s = store.skills.find((x) => x.id === id);
  if (!s) return;
  if (ok) { s.ok_count = (s.ok_count || 0) + 1; s.fail_count = 0; if (ms != null) s.last_ms = ms; }
  else { s.fail_count = (s.fail_count || 0) + 1; }
  s.updated_at = new Date().toISOString();
  saveStore(store);
}

export function listSkills(app = null) {
  const store = loadStore();
  const a = app ? foldApp(app) : "";
  return store.skills.filter((s) => !a || foldApp(s.app) === a);
}

export function clearSkills(app = null) {
  const store = loadStore();
  if (!app) { store.skills = []; saveStore(store); return; }
  const a = foldApp(app);
  store.skills = store.skills.filter((s) => foldApp(s.app) !== a);
  saveStore(store);
}

// Exact regex template match (handles quotes, flexible whitespace, numbers vs strings)
export function matchSkillTemplate(skill, goal) {
  const g = nfc(goal).trim();
  const parts = nfc(skill.template).split(/(\{p\d+\})/);
  const paramKinds = Object.fromEntries((skill.params || []).map((p) => [p.name, p.kind]));
  const seen = new Set();
  const rxStr = parts.map((part) => {
    const m = /^\{(p\d+)\}$/.exec(part);
    if (m) {
      const name = m[1];
      if (seen.has(name)) return `\\k<${name}>`;
      seen.add(name);
      return paramKinds[name] === "digits" ? `(?<${name}>[0-9]+(?:\\.[0-9]+)?)` : `(?<${name}>.+?)`;
    }
    return escRx(part)
      .replace(/\s+/g, "\\s+")
      .replace(/["“”«»]/g, "[\"“”«»]?")
      .replace(/\\\./g, "\\.?");
  }).join("");
  let m;
  try { m = new RegExp(`^\\s*${rxStr}\\s*[.!?]?\\s*$`, "isu").exec(g); } catch { return null; }
  if (!m) return null;
  const values = {};
  for (const name of seen) {
    const v = String(m.groups?.[name] ?? "").trim();
    if (!v) return null;
    values[name] = v;
  }
  return values;
}

// Fuzzy structural skeleton matcher when phrasing varies slightly but app + skeleton + param slots match!
function matchSkillFuzzy(skill, goal) {
  const g = nfc(goal).trim();
  const tplClean = fold(skill.template.replace(/\{p\d+\}/g, " "));
  const tplTokens = new Set(tplClean.split(/[^a-z0-9\p{L}#]+/u).filter((t) => t.length >= 2));
  if (tplTokens.size < 2) return null;

  // Extract quoted strings and standalone numbers from goal in order
  const goalQuotes = [...g.matchAll(/["“«]([^"”»]{1,300})["”»]/g)].map((m) => m[1].trim());
  const goalNums = [...g.matchAll(/(?<![0-9.])([0-9]+(?:\.[0-9]+)?)(?![0-9.])/g)].map((m) => m[1]);

  // Strip quoted strings & numbers from goal to compare non-parameter skeleton words
  let gSkel = g;
  for (const q of goalQuotes) gSkel = gSkel.split(q).join(" ");
  for (const n of goalNums) gSkel = gSkel.replace(new RegExp(`(?<![0-9.])${escRx(n)}(?![0-9.])`), " ");
  const goalTokens = new Set(fold(gSkel).split(/[^a-z0-9\p{L}#]+/u).filter((t) => t.length >= 2));

  let inter = 0;
  for (const t of tplTokens) if (goalTokens.has(t)) inter++;
  const overlap = inter / Math.max(1, Math.min(tplTokens.size, goalTokens.size));
  const jaccard = inter / Math.max(1, tplTokens.size + goalTokens.size - inter);
  if (overlap < 0.8 || jaccard < 0.55) return null;

  const params = skill.params || [];
  const needStr = params.filter((p) => p.kind !== "digits");
  const needDig = params.filter((p) => p.kind === "digits");
  if (needStr.length > goalQuotes.length || needDig.length > goalNums.length) return null;
  if (needStr.length !== goalQuotes.length && needStr.length > 0) return null;
  if (needDig.length !== goalNums.length && needDig.length > 0) return null;

  const values = {};
  let si = 0, di = 0;
  for (const p of params) {
    values[p.name] = p.kind === "digits" ? goalNums[di++] : goalQuotes[si++];
  }
  return values;
}

export function matchSkill(app, goal) {
  const store = loadStore();
  const a = foldApp(app);
  const eligible = store.skills
    .filter((s) => foldApp(s.app) === a && (s.fail_count || 0) < QUARANTINE_FAILS)
    .sort((x, y) => (y.ok_count || 0) - (x.ok_count || 0));

  for (const s of eligible) {
    const vals = matchSkillTemplate(s, goal);
    if (vals) return { skill: s, params: vals, via: "exact_template" };
  }
  for (const s of eligible) {
    const vals = matchSkillFuzzy(s, goal);
    if (vals) return { skill: s, params: vals, via: "fuzzy_skeleton" };
  }
  return null;
}

// Substitute {p1} strings and expand {...p1} digit sequences into single-button presses.
export function instantiateValue(node, params = {}) {
  if (typeof node === "string") {
    return node.replace(/\{(p\d+)\}/g, (_, k) => (params[k] !== undefined ? String(params[k]) : `{${k}}`));
  }
  if (Array.isArray(node)) {
    const out = [];
    for (const item of node) {
      if (typeof item === "string") {
        const sm = /^\{\.\.\.(p\d+)\}$/.exec(item.trim());
        if (sm && params[sm[1]] !== undefined) {
          for (const ch of String(params[sm[1]])) out.push(ch);
          continue;
        }
      }
      out.push(instantiateValue(item, params));
    }
    return out;
  }
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = instantiateValue(v, params);
    }
    return out;
  }
  return node;
}

export async function runCompiledSkill({ app, title, goal, uiSteps } = {}) {
  const hit = matchSkill(app, goal);
  if (!hit) return null;
  const { skill, params, via } = hit;
  const steps = instantiateValue(skill.steps, params);
  const resolvedTitle = title || (skill.title ? instantiateValue(skill.title, params) : undefined);
  const t0 = Date.now();
  const res = await uiSteps({ app, title: resolvedTitle, steps, observe_after: true });
  const ms = Date.now() - t0;
  if (res?.needs_owner || res?.blocked) {
    return { ...res, tier: 1, engine: "river-cua-system1", skill_id: skill.id, matched_via: via, params };
  }
  recordSkillOutcome(skill.id, !!res?.ok, ms);
  if (!res?.ok) {
    return { ok: false, tier: 1, engine: "river-cua-system1", skill_id: skill.id, matched_via: via, params, error: res?.error || "skill replay failed", ms };
  }
  return {
    ...res,
    tier: 1,
    engine: "river-cua-system1",
    skill_id: skill.id,
    matched_via: via,
    params,
    llm_calls: 0,
    tokens: 0,
    ms,
  };
}
