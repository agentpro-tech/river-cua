// Agent access policy parser & evaluator (data-driven via CUA-AGENTS.md).
// Defines per-agent allowed tools, allowed/denied apps, max risk tier, ask_up_to tier, and rate limits.
import { readFileSync, statSync } from "node:fs";
import { timingSafeEqual, createHash } from "node:crypto";
import YAML from "yaml";
import { dataFile, TIERS } from "./context.js";

export const CUA_TOOLS = ["cua_observe", "cua_act", "cua_verify", "cua_run_skill", "cua_learn", "cua_task"];
export const TOOL_RISK = {
  cua_observe: "read_only",
  cua_verify: "read_only",
  cua_learn: "read_only",
  cua_task: "read_only",
  cua_act: "reversible_write",
  cua_run_skill: "reversible_write",
};
export const rank = (tier) => { const i = TIERS.indexOf(String(tier)); return i < 0 ? TIERS.length : i; };
const foldApp = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\.app$/, "").trim();

export const policyFile = () => dataFile("CUA-AGENTS.md");

export function parsePolicy(text, file = "CUA-AGENTS.md") {
  const bad = (m) => { throw new Error(`${file}: ${m}`); };
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
  if (!m) bad("missing YAML frontmatter");
  const fm = YAML.parse(m[1]) || {};
  const agents = {};
  for (const [id, a] of Object.entries(fm.agents || {})) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) bad(`agents.${id}: agent id must use lowercase alphanumeric, - or _`);
    if (!a || typeof a !== "object") bad(`agents.${id}: must be a mapping`);
    const keyEnv = String(a.key_env || "");
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(keyEnv)) bad(`agents.${id}.key_env: must be an uppercase env var name`);
    const tools = Array.isArray(a.tools) ? a.tools.map(String) : bad(`agents.${id}.tools must be a list`);
    for (const t of tools) if (!CUA_TOOLS.includes(t)) bad(`agents.${id}.tools: unknown tool "${t}" (available: ${CUA_TOOLS.join(", ")})`);
    const maxRisk = String(a.max_risk || "read_only");
    if (!TIERS.includes(maxRisk)) bad(`agents.${id}.max_risk: must be one of ${TIERS.join(", ")}`);
    const askUpTo = String(a.ask_up_to || maxRisk);
    if (!TIERS.includes(askUpTo)) bad(`agents.${id}.ask_up_to: must be one of ${TIERS.join(", ")}`);
    if (rank(askUpTo) < rank(maxRisk)) bad(`agents.${id}.ask_up_to: cannot be lower than max_risk (${maxRisk})`);
    const apps = a.apps == null ? ["*"] : Array.isArray(a.apps) ? a.apps.map(String) : bad(`agents.${id}.apps must be a list`);
    const deny = a.deny_apps == null ? [] : Array.isArray(a.deny_apps) ? a.deny_apps.map(String) : bad(`agents.${id}.deny_apps must be a list`);
    const perMin = Number(a.per_minute ?? 30);
    if (!(perMin >= 1 && perMin <= 600)) bad(`agents.${id}.per_minute: must be 1-600`);
    agents[id] = { id, name: String(a.name || id).slice(0, 40), keyEnv, tools, maxRisk, askUpTo, apps, deny, perMin };
  }
  return {
    agents,
    lockMs: Math.min(Math.max(Number(fm.window_lock_ms ?? 15_000), 1_000), 120_000),
    ownerYieldMs: Math.min(Math.max(Number(fm.owner_yield_ms ?? 3_000), 0), 60_000),
  };
}

let cache = null;
export function policyData() {
  const f = policyFile();
  let mt = 0; try { mt = statSync(f).mtimeMs; } catch {}
  if (!cache || cache.f !== f || cache.mt !== mt) {
    try { cache = { f, mt, d: parsePolicy(readFileSync(f, "utf8"), f) }; }
    catch (err) {
      if (!cache || cache.f !== f) {
        console.warn(`[cua-policy] ${err.message}: denying all agents`);
        cache = { f, mt, d: { agents: {}, lockMs: 15_000, ownerYieldMs: 3_000 } };
      } else {
        console.warn(`[cua-policy] ${err.message}: keeping previous policy`);
        cache.mt = mt;
      }
    }
  }
  return cache.d;
}

const h = (s) => createHash("sha256").update(String(s)).digest();
export function agentForKey(key, env = process.env, data = policyData()) {
  const k = String(key || "");
  if (k.length < 24) return null;
  for (const a of Object.values(data.agents)) {
    const want = String(env[a.keyEnv] || "");
    if (want.length >= 24 && timingSafeEqual(h(want), h(k))) return a;
  }
  return null;
}

export function appAllowed(agent, app) {
  const a = foldApp(app);
  if (!a) return true;
  if (agent.deny.some((x) => foldApp(x) === a)) return false;
  return agent.apps.includes("*") || agent.apps.some((x) => foldApp(x) === a);
}

export function checkCall(agent, tool, args = {}, { recent = [], now = Date.now() } = {}) {
  if (!agent) return { code: 401, error: "missing or unknown river-cua agent key" };
  if (!CUA_TOOLS.includes(tool)) return { code: 404, error: `unknown tool ${tool}` };
  if (!agent.tools.includes(tool)) return { code: 403, error: `${agent.name} may not call ${tool} (allowed: ${agent.tools.join(", ")})` };
  const cap = agent.askUpTo || agent.maxRisk;
  if (rank(TOOL_RISK[tool]) > rank(cap)) return { code: 403, error: `${tool} needs at least ${TOOL_RISK[tool]}; ${agent.name} may act only up to ${cap}` };
  if (args.app && !appAllowed(agent, args.app)) return { code: 403, error: `${agent.name} may not touch ${args.app}` };
  const lastMin = recent.filter((t) => now - t < 60_000).length;
  if (lastMin >= agent.perMin) {
    return {
      code: 429,
      error: `${agent.name} made ${lastMin} calls in the last minute (limit ${agent.perMin})`,
      retry_after_ms: 60_000 - (now - Math.min(...recent.filter((t) => now - t < 60_000))),
    };
  }
  return null;
}
