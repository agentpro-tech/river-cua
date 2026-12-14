// RIVER CUA 4.5 — Standalone Embedded Local Runtime (zero external daemon required).
// Powers `river-cua mcp` and `river-cua call` directly for Claude Desktop, Claude Code, Codex,
// Gemini CLI, Cursor, Windsurf, Antigravity, or any MCP client on macOS, Windows, and Android ADB.
//
// Features:
//   - System 1: Auto-Compiled Parameterized Skill Cache (~/.river-cua/cua/skills-v2.json, 0 tokens, <1s)
//   - System 1.5: Warm Multi-LLM Fast Planner (OpenAI, Claude, Gemini, Grok, Muse, DeepSeek, OpenRouter, Ollama, Custom)
//   - System 2: Native macOS (river-ax + river-core-v2 + river-vdisplay), Native/Remote Windows (river-win-core.exe), & Android ADB
//   - Concurrency-safe Consequence Gate (AsyncLocalStorage): ALWAYS blocks secret/password fields, gates external_comm/financial/destructive unless confirmed per-call.
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { configure } from "../lib/context.js";
import { listProviderStatus } from "../lib/llm-providers.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "4.5.0";

const ACT_OPS = new Set([
  "do", "steps", "click", "type", "key", "menu", "scroll", "drag", "zoom", "file_dialog",
  "deep_link", "android_devices", "win_targets", "win_launch", "win_control", "vdisplay",
  "draw", "stream", "swarm", "batch_queue",
  "batch", "interleave", "auto_pace", "reflex_start", "reflex_stop", "rec_start", "rec_stop",
]);

function redactVal(v) {
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === "object" ? redact(x) : x));
  if (v && typeof v === "object") return redact(v);
  return v;
}
function redact(a = {}) {
  return Object.fromEntries(Object.entries(a).map(([k, v]) => [
    k,
    /^(text|value|password|secret|api_?key|token)$/i.test(k) ? `<${String(v ?? "").length} chars>`
      : (k === "type" && typeof v === "string") ? `<${v.length} chars>`
      : redactVal(v),
  ]));
}

export async function createStandaloneRuntime({
  dataDir = process.env.RIVER_CUA_HOME || join(homedir(), ".river-cua"),
  provider = process.env.RIVER_CUA_PROVIDER || "auto",
  model = process.env.RIVER_CUA_MODEL || null,
  baseUrl = process.env.RIVER_CUA_BASE_URL || null,
  env = process.env,
  allowHighRisk = env.RIVER_CUA_ALLOW_HIGH_RISK === "1",
} = {}) {
  const looksDir = join(dataDir, "looks");
  const logsDir = join(dataDir, "logs");
  mkdirSync(join(dataDir, "cua"), { recursive: true });
  mkdirSync(looksDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const axBinPath = env.RIVER_AX_BIN || join(PKG_ROOT, "native", "build", "river-ax");
  const coreV2BinPath = env.RIVER_CORE_V2_BIN || join(PKG_ROOT, "native", "build", "river-core-v2");
  const vdisplayBinPath = env.RIVER_VDISPLAY_BIN || join(PKG_ROOT, "native", "build", "river-vdisplay");
  const winCoreBinPath = env.RIVER_WIN_CORE_BIN || join(PKG_ROOT, "native", "build", "river-win-core.exe");

  configure({
    agentDir: dataDir,
    templateDir: join(PKG_ROOT, "templates"),
    slots: { owner: "the user", you: "you", You: "You", me: "I", Me: "I", agent: "RIVER CUA", AGENT: "RIVER CUA" },
    approval: {
      read_only: "auto",
      reversible_write: "auto-log",
      external_comm: "must-approve",
      financial: "must-approve",
      destructive: "must-approve",
    },
    axBin: axBinPath,
    coreV2Bin: coreV2BinPath,
    winCoreBin: winCoreBinPath,
    apiRoutes: "your host agent's native API tools",
  });

  const ui = await import("../lib/ui-driver.js");
  const coreV2 = await import("../lib/core-v2.js");
  const winCua = await import("../lib/windows-cua.js");
  const effects = await import("../lib/effects.js");
  const fastPlannerMod = await import("../lib/fast-planner.js");
  const streamMod = await import("../lib/stream-engine.js");
  const swarmMod = await import("../lib/swarm-scheduler.js");
  const drawMod = await import("../lib/spatial-draw.js");

  // Concurrency-safe per-call confirmation context (prevents confirm:true from bleeding across parallel MCP requests).
  const callContext = new AsyncLocalStorage();

  // Built-in Standalone Consequence Gate
  const evaluateEffectGate = async (info = {}) => {
    const data = effects.effectsData();
    const cls = effects.classify(data, info);
    // Password / secret fields are NEVER typed into by CUA — non-negotiable security boundary.
    if (cls.level === "secret") {
      return {
        ok: false,
        blocked: true,
        tier_risk: "secret",
        error: `Blocked: "${info.label || info.role || "password field"}" is a secret/password field. Ask the user to enter credentials directly.`,
      };
    }
    if (effects.mustApprove(cls.level)) {
      const store = callContext.getStore();
      const confirmed = Boolean(store?.confirmed);
      if (allowHighRisk || confirmed) return null;
      return {
        ok: false,
        needs_owner: true,
        tier_risk: cls.level,
        reason: cls.why || cls.level,
        error: `Confirmation required (${cls.level}: ${cls.why || info.label || info.op}). Ask the user to confirm this action, then re-invoke with confirm:true.`,
      };
    }
    return null;
  };
  ui.setEffectGate(evaluateEffectGate);

  const planner = fastPlannerMod.createFastPlanner({
    provider,
    model,
    baseUrl,
    env,
  });

  const logAudit = (tool, args, res, ms) => {
    try {
      appendFileSync(
        join(logsDir, "audit.jsonl"),
        JSON.stringify({ at: new Date().toISOString(), tool, args: redact(args), ok: !!res?.ok, ms }) + "\n"
      );
    } catch {}
  };

  async function status() {
    const isMac = process.platform === "darwin";
    const isWin = process.platform === "win32";
    const v2 = isMac
      ? await coreV2.coreV2Status().catch(() => ({ ok: false }))
      : { ok: false, skipped: true, reason: `macOS-only (current: ${process.platform})` };
    const winCore = isWin
      ? await winCua.windowsLocalStatus(env).catch((e) => ({ ok: false, error: String(e?.message || e) }))
      : { ok: false, built: existsSync(winCoreBinPath), remote_supported: true };
    const skills = planner.listSkills();
    const providers = listProviderStatus(env);
    return {
      ok: true,
      mode: "standalone",
      platform: process.platform,
      arch: process.arch,
      version: VERSION,
      data_dir: dataDir,
      native: {
        ...(isMac ? {
          river_ax: existsSync(axBinPath) ? axBinPath : null,
          river_core_v2: v2,
          river_vdisplay: existsSync(vdisplayBinPath) ? vdisplayBinPath : null,
        } : {}),
        ...(isWin ? {
          river_win_core: winCore,
        } : {
          windows_remote: { supported: true, hint: "Use app:'win:<host>' or 'win:<host>:<app>'" },
        }),
      },
      skills_compiled: skills.length,
      active_provider: providers.find((p) => p.active)?.id || "none (host-LLM + System 1 mode)",
      providers: providers.map((p) => ({ id: p.id, name: p.name, configured: p.configured, active: p.active, default_model: p.default_model })),
    };
  }

  async function call(tool, rawArgs = {}) {
    const t0 = Date.now();
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const out = await callContext.run({ confirmed: Boolean(args.confirm) }, async () => {
      try {
        switch (tool) {
          case "cua_status":
            return await status();

          case "cua_observe":
            return args.image
              ? await ui.uiLook({ app: args.app, title: args.title, window_id: args.window_id, full_screen: args.full_screen }, looksDir)
              : await ui.uiInspect({
                  app: args.app,
                  title: args.title,
                  window_id: args.window_id,
                  query: args.query,
                  max_elements: args.max_elements,
                  delta: args.delta,
                  since_gen: args.since_gen,
                  ocr: args.ocr,
                  accurate: args.accurate,
                  include_icons: args.include_icons,
                  include_panels: args.include_panels,
                  min_confidence: args.min_confidence,
                  roi: args.roi,
                  group_blocks: args.group_blocks,
                  languages: args.languages,
                });

          case "cua_act": {
            const act = String(args.action || "");
            if (!ACT_OPS.has(act)) {
              return { ok: false, error: `action must be one of ${[...ACT_OPS].join(", ")}` };
            }
            const { action, confirm, ...rest } = args;
            if (act === "do") return await planner.cuaDo(rest);
            if (act === "steps") return await ui.uiSteps(rest);
            if (act === "draw") return await drawMod.uiDraw({ ...rest, env });
            if (act === "stream") return await streamMod.uiStream({ ...rest, confirm: Boolean(confirm) });
            if (act === "swarm") return await swarmMod.uiSwarm({ ...rest, planner, env });
            if (act === "batch_queue") {
              const op = String(rest.op || rest.queue_action || "list");
              if (op === "clear") { streamMod.clearBatchQueue({ app: rest.app, status: rest.status }); return { ok: true, cleared: rest.app || "all" }; }
              return { ok: true, items: streamMod.listBatchQueue({ app: rest.app, status: rest.status }) };
            }
            if (act === "click") return await ui.uiClick(rest);
            if (act === "type") return await ui.uiType(rest);
            if (act === "key") return await ui.uiKey(rest);
            if (act === "menu") return await ui.uiMenu(rest);
            if (act === "scroll") return await ui.uiScroll(rest);
            if (act === "drag") return await ui.uiDrag(rest);
            if (act === "zoom") return await ui.uiZoom(rest);
            if (act === "file_dialog") return await ui.uiFileDialog({ ...rest, confirm: Boolean(confirm) });
            if (act === "deep_link") return await ui.uiDeepLink(rest);
            if (act === "android_devices") return await ui.uiAndroidDevices(rest);
            if (act === "win_targets") return await ui.uiWinTargets(rest);
            if (act === "win_launch") return await ui.uiWinLaunch(rest);
            if (act === "win_control") return await ui.uiWinControl(rest);
            if (act === "vdisplay") return await ui.uiVDisplay(rest);
            if (act === "batch") return await ui.uiBatch(rest);
            if (act === "interleave") return await ui.uiInterleave(rest);
            if (act === "auto_pace") return await ui.uiAutoPace(rest);
            if (act === "reflex_start" || act === "reflex_stop") return await ui.uiReflex({ ...rest, action: act === "reflex_stop" ? "stop" : "start" });
            if (act === "rec_start" || act === "rec_stop") return await ui.uiRecord({ ...rest, action: act === "rec_stop" ? "stop" : "start" });
            return { ok: false, error: `unhandled action: ${act}` };
          }

          case "cua_verify": {
            if ((Array.isArray(args.roi) && args.roi.length === 4) || args.ref_path) {
              const vr = await ui.uiVerifyRoi({
                app: args.app,
                roi: args.roi,
                save_baseline: args.save_baseline,
                threshold: args.threshold,
                min_pixels: args.min_pixels,
                ref_path: args.ref_path,
                off_x: args.off_x,
                off_y: args.off_y,
                tile_size: args.tile_size,
                scale: args.scale,
              });
              return vr?.ok ? { ...vr, met: vr.met !== undefined ? !!vr.met : !!vr.verified } : { ok: false, met: false, error: vr?.error || "visual verify failed" };
            }
            const want = String(args.text || args.element || "").trim().toLowerCase();
            if (!want) {
              return { ok: false, met: false, error: "provide text or element (or roi / ref_path for visual verify)" };
            }
            const obs = await ui.uiInspect({ app: args.app, title: args.title, query: args.text || args.element, max_elements: 450 });
            if (!obs?.ok) return { ok: false, met: false, error: obs?.error || "could not inspect window" };
            const met = JSON.stringify(obs).toLowerCase().includes(want);
            return { ok: true, met, app: obs.app, ...(met ? {} : { note: "not found in the readable tree of the window" }) };
          }

          case "cua_run_skill": {
            const goal = String(args.task || args.goal || "").trim();
            if (!goal) return { ok: false, error: "task (or goal) is required" };
            return await planner.cuaDo({
              app: args.app,
              title: args.title,
              goal,
              mode: args.mode || "auto",
              provider: args.provider,
              model: args.model,
              base_url: args.base_url,
              max_turns: args.max_turns,
              auto_learn: args.auto_learn,
            });
          }

          case "cua_learn": {
            const goalText = String(args.template || args.goal || "").trim();
            if (!args.app || !goalText || !Array.isArray(args.steps) || !args.steps.length) {
              return { ok: false, error: "app, template (or goal), and non-empty steps array are required" };
            }
            const sk = planner.compileSkill({
              app: String(args.app),
              title: args.title || null,
              goal: goalText,
              steps: args.steps.slice(0, 40),
            });
            if (!sk) {
              return { ok: false, error: "could not compile skill (avoid numeric element_index; use semantic label/role/near)" };
            }
            const saved = planner.upsertSkill(sk);
            return {
              ok: true,
              status: "compiled",
              skill_id: saved.id,
              template: saved.template,
              params: saved.params,
              note: "Compiled into System 1 skill cache (~/.river-cua/cua/skills-v2.json). Future matching goals run in <1s with 0 LLM tokens.",
            };
          }

          case "cua_task":
            return { ok: true, mode: "standalone", running: false, skills: planner.listSkills().length, note: "Standalone MCP executes synchronously per tool call; use cua_status for full engine & provider diagnostics." };

          default:
            return { ok: false, error: `unknown tool: ${tool}` };
        }
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    });

    logAudit(tool, args, out, Date.now() - t0);
    return out;
  }

  return {
    version: VERSION,
    dataDir,
    call,
    status,
    listSkills: (app) => planner.listSkills(app),
    clearSkills: (app) => planner.clearSkills(app),
    listProviders: () => listProviderStatus(env),
    _evaluateEffectGate: evaluateEffectGate,
    _runInConfirmContext: (confirmed, fn) => callContext.run({ confirmed: Boolean(confirmed) }, fn),
  };
}
