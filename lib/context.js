// Runtime configuration for RIVER CUA.
// Call configure() once before loading driver modules to set agent data directories,
// template paths, approval policies, and native binary locations.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
export const TIERS = ["read_only", "reversible_write", "external_comm", "financial", "destructive"];
const APPROVALS = new Set(["auto", "auto-log", "soft-hold", "must-approve"]);

function defaultNativeBin(name) {
  const local = join(PKG, "native", "build", name);
  if (existsSync(local)) return local;
  const monorepo = join(PKG, "..", "..", "native", "build", name);
  return existsSync(monorepo) ? monorepo : local;
}

const ctx = {
  agentDir: process.env.RIVER_CUA_AGENT_DIR || null,
  templateDir: process.env.RIVER_CUA_TEMPLATES || (existsSync(join(PKG, "templates")) ? join(PKG, "templates") : join(PKG, "..", "..", "templates", "assistant")),
  slots: { owner: "the owner", you: "you", You: "You", me: "I", Me: "I", agent: "RIVER CUA", AGENT: "RIVER CUA" },
  approval: { read_only: "auto", reversible_write: "auto-log", external_comm: "must-approve", financial: "must-approve", destructive: "must-approve" },
  apiRoutes: "the host agent's API tools",
  axBin: process.env.RIVER_AX_BIN || defaultNativeBin("river-ax"),
  coreV2Bin: process.env.RIVER_CORE_V2_BIN || defaultNativeBin("river-core-v2"),
  winCoreBin: process.env.RIVER_WIN_CORE_BIN || defaultNativeBin("river-win-core.exe"),
  configured: false,
};

// configure({ agentDir, templateDir, slots, approval, axBin, coreV2Bin, winCoreBin, apiRoutes }):
// Re-callable; only updates explicitly provided keys.
export function configure(o = {}) {
  if (o.agentDir !== undefined) ctx.agentDir = o.agentDir ? String(o.agentDir) : null;
  if (o.templateDir) ctx.templateDir = String(o.templateDir);
  if (o.slots && typeof o.slots === "object") for (const [k, v] of Object.entries(o.slots)) if (v != null) ctx.slots[k] = String(v);
  if (o.approval && typeof o.approval === "object") for (const t of TIERS) if (APPROVALS.has(o.approval[t])) ctx.approval[t] = o.approval[t];
  if (o.axBin) ctx.axBin = String(o.axBin);
  if (o.coreV2Bin) ctx.coreV2Bin = String(o.coreV2Bin);
  if (o.winCoreBin) ctx.winCoreBin = String(o.winCoreBin);
  if (o.apiRoutes) ctx.apiRoutes = String(o.apiRoutes);
  ctx.configured = true;
}

// Read-only config file resolution: prefers user agentDir override, falls back to package templates.
export function dataFile(name) {
  const own = ctx.agentDir ? join(ctx.agentDir, name) : null;
  return own && existsSync(own) ? own : join(ctx.templateDir, name);
}

// Writable runtime state resolution: NEVER writes inside package templates/.
export function runtimeDir() {
  return ctx.agentDir || process.env.RIVER_CUA_HOME || join(homedir(), ".river-cua");
}

export function runtimeFile(relPath) {
  return join(runtimeDir(), relPath);
}

const SLOT = /⟨([A-Za-z]+)⟩/g;
export const fill = (s) => (typeof s === "string" && s.includes("⟨") ? s.replace(SLOT, (m, k) => (k in ctx.slots ? ctx.slots[k] : m)) : s);
export const approvalFor = (tier) => ctx.approval[TIERS.includes(tier) ? tier : "destructive"];
export const axBin = () => ctx.axBin;
export const coreV2Bin = () => ctx.coreV2Bin;
export const winCoreBin = () => ctx.winCoreBin;
export const apiRoutes = () => ctx.apiRoutes;
export const agentTitle = () => ctx.slots.AGENT;
export const agentDir = () => ctx.agentDir;
