// Consequence classifier & line-break policy (data-driven via EFFECTS.md).
// Evaluates risk tiers: secret (always blocked) > financial > destructive > external_comm > reversible_write.
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { dataFile, approvalFor } from "./context.js";

export const LEVELS = ["read_only", "reversible_write", "external_comm", "financial", "destructive", "secret"];
const ORDER = ["financial", "destructive", "external_comm"];
export const effectsFile = () => dataFile("EFFECTS.md");

export const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[đĐ]/g, "d").toLowerCase().replace(/\s+/g, " ").trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (list) => (list.length ? new RegExp(`(^|[^a-z0-9.])(${list.map((x) => esc(norm(x))).sort((a, b) => b.length - a.length).join("|")})(?=$|[^a-z0-9])`) : null);
const keyName = (k) => { const l = String(k).toLowerCase().trim(); return { enter: "return", backspace: "delete", option: "alt", opt: "alt", command: "cmd", control: "ctrl" }[l] || l; };
const MODS = new Set(["cmd", "shift", "alt", "ctrl", "fn"]);
export const chord = (keys) => {
  const list = (Array.isArray(keys) ? keys : String(keys || "").split("+")).map(keyName).filter(Boolean);
  const mods = [...new Set(list.filter((k) => MODS.has(k)))].sort();
  const main = list.filter((k) => !MODS.has(k)).pop() || "";
  return { mods, main, id: [...mods, main].join("+") };
};

export function parseEffects(text, file = effectsFile()) {
  const bad = (m) => { throw new Error(`${file}: ${m}`); };
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
  if (!m) bad("missing YAML frontmatter");
  const fm = YAML.parse(m[1]) || {};
  const list = (v, w) => (v === undefined ? [] : Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim()) ? v : bad(`${w} must be a list of strings`));
  const labels = {};
  for (const lv of ORDER) labels[lv] = list(fm.labels?.[lv], `labels.${lv}`);
  if (!ORDER.some((lv) => labels[lv].length)) bad("labels cannot be empty");
  const lb = fm.line_break || {};
  const lbChord = (v, w) => { const c = chord(list(v, w)); if (c.main !== "return") bad(`${w} must end with return`); if (!c.mods.length) bad(`${w} cannot be bare Return`); return [...c.mods, c.main]; };
  const apps = {};
  for (const [k, v] of Object.entries(lb.apps || {})) apps[norm(k)] = lbChord(v, `line_break.apps.${k}`);
  const t = fm.texts || {};
  for (const k of ["needs_ok", "secret"]) if (typeof t[k] !== "string" || !t[k].trim()) bad(`texts.${k} is empty`);
  return {
    labels, labelRe: Object.fromEntries(ORDER.map((lv) => [lv, wordRe(labels[lv])])),
    messagingApps: wordRe(list(fm.messaging_apps, "messaging_apps")), messagingWeb: wordRe(list(fm.messaging_web, "messaging_web")),
    harmlessApps: wordRe(list(fm.harmless_apps, "harmless_apps")),
    destructiveKeys: new Set(list(fm.destructive_keys, "destructive_keys").map((k) => chord(k).id)),
    lineBreak: { default: lbChord(lb.default || ["shift", "return"], "line_break.default"), apps },
    texts: t,
  };
}
let cache = null;
export function effectsData() {
  const f = effectsFile(), mt = statSync(f).mtimeMs;
  if (!cache || cache.f !== f || cache.mt !== mt) {
    try { cache = { f, mt, d: parseEffects(readFileSync(f, "utf8"), f) }; }
    catch (err) { if (!cache || cache.f !== f) throw err; console.warn(`[effects] ${err.message}: keeping previous config`); cache.mt = mt; }
  }
  return cache.d;
}
effectsData();

const test = (re, s) => !!(re && s && re.test(norm(s)));
export const isMessaging = (D, { app = "", bundle = "", origin = "", tab = "" } = {}) =>
  test(D.messagingApps, app) || test(D.messagingApps, bundle) || test(D.messagingWeb, origin) || test(D.messagingWeb, tab);
export function labelLevel(D, label) {
  for (const lv of ORDER) if (test(D.labelRe[lv], label)) return lv;
  return null;
}
const SECURE = /securetextfield/i;

export function classify(D, q = {}) {
  const { op = "", label = "", role = "", subrole = "", app = "", bundle = "", origin = "", tab = "", keys = null, text = "", web = false } = q;
  const ctx = { app, bundle, origin, tab };
  const messaging = isMessaging(D, ctx);
  const harmless = test(D.harmlessApps, app) || test(D.harmlessApps, bundle);
  const out = (level, why) => ({ level, why, messaging });
  if (op === "type" || op === "web_type") {
    if (SECURE.test(role) || SECURE.test(subrole)) return out("secret", "password field");
    return out("reversible_write", "typing (line breaks are never the send key)");
  }
  if (op === "key" || op === "web_key") {
    const c = chord(keys);
    if (D.destructiveKeys.has(c.id)) return out("destructive", `shortcut ${c.id}`);
    const sendish = c.main === "return" && !c.mods.includes("shift") && !c.mods.includes("alt");
    if (sendish && messaging) return out("external_comm", `${c.id} in a messaging ${web ? "page" : "app"}`);
    if (sendish && q.unknownTarget) return out("external_comm", `${c.id} with no known target window`);
    return out("reversible_write", `key ${c.id}`);
  }
  if (["click", "press", "menu", "web_click"].includes(op)) {
    const lv = harmless ? null : labelLevel(D, label);
    if (lv) return out(lv, `"${String(label).slice(0, 60)}"`);
    if (messaging && !String(label).trim() && /button|unknown|^$/i.test(role || "unknown")) return out("external_comm", `unlabeled ${role || "spot"} in a messaging ${web ? "page" : "app"}`);
    return out("reversible_write", label ? `"${String(label).slice(0, 60)}"` : "no label");
  }
  return out("reversible_write", op || "action");
}

export function lineBreakFor(D, { bundle = "", app = "" } = {}) {
  return D.lineBreak.apps[norm(bundle)] || D.lineBreak.apps[norm(app)] || D.lineBreak.default;
}

export const mustApprove = (level) => { const p = approvalFor(level); return p === "must-approve" || p === "soft-hold"; };

export function effectSummary(q = {}, r = {}) {
  const where = q.app || q.tab || q.origin || q.bundle || "";
  const inWhere = where ? ` in ${String(where).slice(0, 40)}` : "";
  if (q.op === "menu") return `menu ${String(q.path || q.label || "").slice(0, 80)}${inWhere}`;
  if (q.op === "key" || q.op === "web_key") return `key ${chord(q.keys).id}${inWhere}`;
  if (q.op === "type" || q.op === "web_type") return `type text${inWhere}`;
  const what = String(q.label || "").trim() ? `click "${String(q.label).slice(0, 60)}"` : `click unlabeled target`;
  return `${what}${inWhere}`;
}
