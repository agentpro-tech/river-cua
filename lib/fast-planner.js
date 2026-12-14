// RIVER CUA 3.0 — System 1.5 Warm Multi-LLM Fast Planner (`cuaDo`) + Automatic System 1 Cascade.
// Runs warm inside the local process (ZERO CLI/MCP cold-start!) using any fast LLM provider:
// OpenAI (gpt-5.4-mini), Anthropic Claude (claude-haiku-4-5), Google Gemini (gemini-2.5-flash / gemini-3-flash),
// xAI Grok (grok-4-fast), Meta Muse (muse-spark-1.3), DeepSeek, OpenRouter, Ollama (local/free), or custom OpenAI-compatible.
// Auto-compiles successful multi-step workflows into System 1 (`skill-cache.js`) for <1s, 0-token parameterized replay!
// Every write step still passes through the owner's consequence gate (`gate`).
import { uiInspect, uiSteps } from "./ui-driver.js";
import { compileSkill, upsertSkill, runCompiledSkill, listSkills, clearSkills } from "./skill-cache.js";
import { resolveProviderConfig, callPlannerLLM, listProviderStatus } from "./llm-providers.js";
import { classifySurface } from "./capability-router.js";
import { uiDraw } from "./spatial-draw.js";

const SYSTEM_PROMPT = `You are RIVER CUA 3.0 System 1.5 — an ultra-fast macOS desktop & web GUI planner.
Given the current compact Accessibility state of ONE app window and a Goal, output STRICT JSON ONLY (no markdown fences):
{
  "status": "act" | "done" | "escalate",
  "steps": [ ... ],
  "expect_done": true | false,
  "needs_readback": true | false,
  "verify_contains": "optional short substring expected in final observe",
  "answer": "concise final answer when status is done (include exact verified numbers/versions/codes)",
  "reason": "only when status is escalate"
}

Available step objects inside "steps" (executed sequentially in ONE native call in the background):
- {"click": "Visible Label"} or {"click": {"label": "Like", "role": "button", "near": "Post #19"}} or {"click": {"rx": 0.85, "ry": 0.14}} (normalized [0..1] coords for unlabeled icons/opaque windows; supports hover:true, modifiers:["cmd"], hold_ms:600)
- {"click": {"labels": ["All Clear","2","4","7","*","1","8","="]}}  (fast multi-button sequence; operator aliases *, /, -, +, =, All Clear work automatically)
- {"type": {"role": "textarea", "text": "line1\\nline2", "replace": true, "press_enter": false}}
- {"type": {"label": "Search", "role": "textfield", "text": "GPU", "replace": true, "press_enter": true}}
- {"type": {"role": "textfield", "near": "Post #14", "text": "reply text", "replace": true}}
- {"type": {"text": "FolderName", "press_enter": true}}  (types into currently active inline rename / focused input — also works on opaque surfaces via Telex-safe Unicode!)
- {"menu": "File > New Folder"} or {"menu": "File > New Note"}
- {"key": ["cmd","f"]} or {"key": ["cmd","shift","n"]} or {"key": "return"}
- {"scroll_until": {"text": "Post #19", "direction": "down", "max_scrolls": 14}}  (scrolls AX or opaque OCR feeds until target text is visible!)
- {"scroll": {"direction": "down", "amount": 6}}
- {"wait_for": {"label": "About", "text": "macOS", "role": "textfield", "timeout_ms": 2500}}
- {"observe": true}  (captures intermediate screen texts inside results — great between chained calculations or pages!)
- {"if_exists": {"label": "Continue"}, "then": [{"click": "Continue"}]}
- {"sleep": 250}

CRITICAL RULES FOR SPEED & ACCURACY:
1. Bundle ALL deterministic steps into ONE "steps" array whenever possible!
   - Example (chained calculations): [{"click":{"labels":["All Clear","1","2","5","+","3","7","5","=","*","1","4","="]}},{"observe":true},{"click":{"labels":["All Clear","9","8","7","6","-","4","3","2","1","="]}},{"observe":true},{"click":{"labels":["All Clear","3","4","5","*","6","7","="]}}]
   - Example (Finder new folder): [{"menu":"File > New Folder"},{"sleep":250},{"type":{"text":"KetQuaAB","press_enter":true}},{"wait_for":{"text":"KetQuaAB","timeout_ms":1500}}]
   - Example (Feed scroll + react + reply): [{"scroll_until":{"text":"Post #14","direction":"down"}},{"click":{"label":"Reply","role":"button","near":"Post #14"}},{"wait_for":{"role":"textarea","timeout_ms":1500}},{"type":{"role":"textarea","near":"Post #14","text":"...","replace":true}},{"click":{"label":"Send Reply","role":"button","near":"Post #14"}}]
   - Example (System Settings About): [{"click":"General"},{"wait_for":{"label":"About","timeout_ms":2500}},{"click":"About"},{"sleep":350}]
2. ALWAYS target controls semantically by "label" + "role" (+ "near" when multiple cards/posts share labels like "Like", "Fire", "Reply", "Send Reply") instead of numeric "element_index", so compiled System 1 skills generalize across runs! Use the exact unique label shown in elements (e.g. "Like Post #19") when available.
3. If the goal requires reading/reporting an unknown value (version number, calculation display, secret code from a thread), set "needs_readback": true (and "expect_done": false) so you receive the post-action observe and report the exact verified value on the next turn!
4. If the goal is purely writing/creating/reacting/replying and all steps succeed cleanly, set "expect_done": true and "verify_contains": "<short expected text>" to finish in 1 single turn!
5. Never invent facts not present in the observed window state. Never save/close if the goal says not to. Keep JSON compact on one line without trailing commentary.`;

function formatObserveCompact(obs) {
  if (!obs) return "(no state)";
  const els = (obs.elements || []).slice(0, 140).map((e) => {
    const parts = [`[${e.i}]`, e.role];
    if (e.label) parts.push(`"${String(e.label).slice(0, 55)}"`);
    if (e.value && e.role !== "AXOCRText") parts.push(`val="${String(e.value).slice(0, 75)}"`);
    if (e.region) parts.push(`region=${e.region}`);
    if (e.rx !== undefined && e.ry !== undefined) parts.push(`pos=(rx:${e.rx},ry:${e.ry})`);
    if (e.enabled === false) parts.push("(disabled)");
    return parts.join(" ");
  });
  const texts = (obs.texts || []).slice(0, 90).map((t) => String(t).slice(0, 100));
  const modeHdr = obs.opaque_surface ? " [OPAQUE SURFACE — local Vision OCR + AXVisualIcon coords; click OCR labels or {rx,ry}]" : "";
  return [
    `ELEMENTS (${els.length}/${obs.total || els.length})${modeHdr}:`,
    els.join("\n"),
    texts.length ? `\nTEXTS:\n${texts.join(" | ")}` : "",
  ].join("\n");
}

function parsePlanJson(raw) {
  const s = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try { return JSON.parse(s); } catch {}
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch {}
  }
  return null;
}

export function createFastPlanner({
  provider = null,
  apiKey = null,
  baseUrl = null,
  onUsage = null,
  model = null,
  tier = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {

  async function callFastLLM(userPayload, { effort = "none", overrideProvider = null, overrideModel = null, overrideBaseUrl = null } = {}) {
    const cfg = resolveProviderConfig({
      provider: overrideProvider || provider,
      model: overrideModel || model,
      apiKey: overrideProvider && overrideProvider !== provider ? null : apiKey,
      baseUrl: overrideBaseUrl || baseUrl,
      tier,
      env,
    });
    if (cfg.error) {
      const err = new Error(cfg.error);
      err.no_provider = !!cfg.no_provider;
      throw err;
    }
    const res = await callPlannerLLM({
      config: cfg,
      systemPrompt: SYSTEM_PROMPT,
      userPayload,
      effort,
      maxTokens: 1600,
      fetchImpl,
    });
    if (onUsage && res.usage) {
      try { onUsage(res.model, res.usage, cfg.tier, res.provider); } catch {}
    }
    return res;
  }

  // Main unified entry: System 1 (compiled parameterized cache, 0 LLM tokens) -> System 1.5 (warm multi-LLM fast planner).
  async function cuaDo({
    app,
    title,
    goal,
    task,
    mode = "auto",        // "auto" (S1 -> S1.5) | "system1" (S1 only) | "cold" / "system1.5" (skip S1)
    provider: reqProvider = null,
    model: reqModel = null,
    base_url: reqBaseUrl = null,
    max_turns = 5,
    auto_learn = true,
  } = {}) {
    const reqGoal = String(goal || task || "").trim();
    if (!reqGoal) return { ok: false, error: "goal (or task) is required" };
    const tAll0 = Date.now();

    // ── P0 Hybrid Capability Router: auto-route spatial drawing goals straight to uiDraw (never spin 8 blind AX turns on Freeform/Krita!) ──
    const route = classifySurface({ app, title, goal: reqGoal });
    if (route.lane === "canvas_spatial") {
      const dr = await uiDraw({
        app,
        title,
        subject: reqGoal,
        provider: reqProvider || provider,
        model: reqModel || model,
        env: getEnv(),
      });
      return {
        ...dr,
        routed_lane: route.lane,
        route_reason: route.reason,
        answer: dr.ok
          ? `DONE (${dr.strategy}, ${dr.strokes_drawn} strokes, ${dr.changed_pixels} verified ink pixels).`
          : (dr.error || "drawing failed"),
      };
    }

    // ── Tier 1: System 1 Compiled Parameterized Skill Cache (0 LLM tokens, <1s) ──
    if (mode !== "cold" && mode !== "system1.5") {
      const s1 = await runCompiledSkill({ app, title, goal: reqGoal, uiSteps });
      if (s1?.needs_owner || s1?.blocked) return s1;
      if (s1?.ok) {
        const midTexts = (s1.results || []).flatMap((r) => Array.isArray(r.texts) ? r.texts.slice(0, 8) : []);
        const endTexts = (s1.observe?.texts || []).slice(0, 14);
        return {
          ...s1,
          answer: s1.answer || `DONE (System 1 skill ${s1.skill_id}). Observed: ${[...midTexts, ...endTexts].join(" | ")}`,
        };
      }
      if (mode === "system1") {
        return s1 || { ok: false, tier: 1, engine: "river-cua-system1", error: `no compiled System 1 skill matched "${reqGoal.slice(0, 80)}" for ${app}` };
      }
    }

    // Check provider availability BEFORE observing so zero-key host-LLM clients get instant feedback
    const probeCfg = resolveProviderConfig({
      provider: reqProvider || provider,
      model: reqModel || model,
      apiKey: reqProvider && reqProvider !== provider ? null : apiKey,
      baseUrl: reqBaseUrl || baseUrl,
      tier,
      env,
    });
    if (probeCfg.error) {
      return {
        ok: false,
        tier: 1.5,
        engine: "river-cua-system1.5",
        escalated: true,
        no_provider: !!probeCfg.no_provider,
        error: probeCfg.error,
        hint: "Execute directly with cua_observe + cua_act(action:'steps'), or set an API key (OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY / XAI_API_KEY / META_API_KEY / OLLAMA_HOST) to enable System 1.5 auto-planning.",
        ms: Date.now() - tAll0,
      };
    }

    // ── Tier 1.5: Warm Multi-LLM Fast Planner (supports AX trees AND opaque Vision OCR + Icon surfaces!) ──
    const tObs0 = Date.now();
    const initObs = await uiInspect({ app, title, max_elements: 500, include_icons: true });
    let driverMs = Date.now() - tObs0;
    if (!initObs?.ok) {
      return { ok: false, tier: 1.5, engine: "river-cua-system1.5", error: initObs?.error || `could not inspect ${app}`, ms: Date.now() - tAll0 };
    }

    let currentObs = {
      elements: initObs.elements, texts: initObs.texts, total: initObs.total,
      opaque_surface: !!initObs.opaque_surface,
    };
    const history = [];
    const allExecutedSteps = [];
    let llmMs = 0, llmCalls = 0, inputTokens = 0, outputTokens = 0;
    let lastFrontUnchanged = initObs.front_unchanged;
    let lastCursorMoved = initObs.cursor_moved;
    let finalAnswer = "";
    const turnLimit = Math.max(1, Math.min(8, Number(max_turns) || 5));

    for (let turn = 1; turn <= turnLimit; turn++) {
      const histText = history.length
        ? `\nHISTORY:\n${history.map((h) => `Turn ${h.turn}: steps=${JSON.stringify(h.steps)} -> ok=${h.ok}${h.error ? ` err=${h.error}` : ""}${h.mid_texts?.length ? ` mid_texts=${JSON.stringify(h.mid_texts)}` : ""}`).join("\n")}`
        : "";
      const prompt = [
        `APP: ${initObs.app || app}${title ? ` (window title filter: "${title}")` : ""}`,
        `GOAL: ${reqGoal}`,
        `TURN: ${turn}/${turnLimit}`,
        histText,
        `\nCURRENT WINDOW STATE:\n${formatObserveCompact(currentObs)}`,
        `\nReturn your next action or final answer as strict JSON.`,
      ].join("\n");

      let llm;
      try {
        llm = await callFastLLM(prompt, {
          effort: "none",
          overrideProvider: reqProvider,
          overrideModel: reqModel,
          overrideBaseUrl: reqBaseUrl,
        });
      } catch (e) {
        return {
          ok: false, tier: 1.5, engine: "river-cua-system1.5", provider: probeCfg.provider, escalated: true,
          no_provider: !!e.no_provider,
          error: e.message, turns: turn, ms: Date.now() - tAll0, driver_ms: driverMs, llm_ms: llmMs,
        };
      }
      llmCalls++;
      llmMs += llm.ms;
      inputTokens += llm.usage?.input_tokens || 0;
      outputTokens += llm.usage?.output_tokens || 0;

      let plan = parsePlanJson(llm.text);
      if (!plan) {
        try {
          const llm2 = await callFastLLM(prompt + "\nIMPORTANT: Output a single compact valid JSON object only.", {
            effort: "low",
            overrideProvider: reqProvider,
            overrideModel: reqModel,
            overrideBaseUrl: reqBaseUrl,
          });
          llmCalls++; llmMs += llm2.ms;
          inputTokens += llm2.usage?.input_tokens || 0;
          outputTokens += llm2.usage?.output_tokens || 0;
          plan = parsePlanJson(llm2.text);
          if (plan) llm = llm2;
        } catch {}
      }
      if (!plan) {
        return {
          ok: false, tier: 1.5, engine: "river-cua-system1.5", provider: llm.provider, model: llm.model, escalated: true,
          error: `fast planner returned non-JSON (len=${llm.text.length}, status=${llm.status}): ${llm.text.slice(0, 100)} ... ${llm.text.slice(-100)}`,
          turns: turn, ms: Date.now() - tAll0, driver_ms: driverMs, llm_ms: llmMs,
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        };
      }

      if (plan.status === "escalate") {
        return {
          ok: false, tier: 1.5, engine: "river-cua-system1.5", provider: llm.provider, model: llm.model, escalated: true,
          reason: plan.reason || "escalated to System 2", turns: turn, ms: Date.now() - tAll0,
          driver_ms: driverMs, llm_ms: llmMs, llm_calls: llmCalls,
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
          observe: currentObs,
        };
      }

      if (plan.status === "done") {
        finalAnswer = String(plan.answer || "DONE");
        let compiledSkillId = null;
        if (auto_learn && allExecutedSteps.length > 0) {
          const sk = compileSkill({ app: initObs.app || app, title, goal: reqGoal, steps: allExecutedSteps, last_ms: driverMs });
          if (sk) { upsertSkill(sk); compiledSkillId = sk.id; }
        }
        return {
          ok: true, tier: 1.5, engine: "river-cua-system1.5", provider: llm.provider, model: llm.model,
          app: initObs.app || app, turns: turn, ms: Date.now() - tAll0,
          driver_ms: driverMs, llm_ms: llmMs, llm_calls: llmCalls,
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
          answer: finalAnswer,
          steps_executed: allExecutedSteps.length,
          compiled_skill_id: compiledSkillId,
          front_unchanged: lastFrontUnchanged,
          cursor_moved: lastCursorMoved,
          observe: currentObs,
        };
      }

      const steps = Array.isArray(plan.steps) ? plan.steps : [];
      if (!steps.length) {
        return {
          ok: false, tier: 1.5, engine: "river-cua-system1.5", provider: llm.provider, model: llm.model, escalated: true,
          error: "planner returned act with empty steps", turns: turn, ms: Date.now() - tAll0,
          driver_ms: driverMs, llm_ms: llmMs, usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        };
      }

      const td0 = Date.now();
      const stepRes = await uiSteps({ app, title, steps, observe_after: true });
      driverMs += Date.now() - td0;
      if (stepRes?.needs_owner || stepRes?.blocked) {
        return { ...stepRes, tier: 1.5, engine: "river-cua-system1.5", provider: llm.provider, turns: turn, ms: Date.now() - tAll0 };
      }
      if (stepRes?.front_unchanged !== undefined) lastFrontUnchanged = stepRes.front_unchanged;
      if (stepRes?.cursor_moved !== undefined) lastCursorMoved = stepRes.cursor_moved;

      const midTexts = (stepRes?.results || []).filter((r) => Array.isArray(r.texts)).map((r) => r.texts);
      history.push({ turn, steps, ok: !!stepRes?.ok, error: stepRes?.error || null, mid_texts: midTexts });
      if (stepRes?.ok) allExecutedSteps.push(...steps);
      if (stepRes?.observe) currentObs = stepRes.observe;

      // Single-turn fast completion when caller doesn't need dynamic readback and verify_contains matches!
      if (stepRes?.ok && plan.expect_done === true && !plan.needs_readback) {
        const wantSub = String(plan.verify_contains || "").trim().toLowerCase();
        const hay = JSON.stringify(currentObs || {}).toLowerCase();
        if (!wantSub || hay.includes(wantSub)) {
          finalAnswer = String(plan.answer || "DONE");
          let compiledSkillId = null;
          if (auto_learn && allExecutedSteps.length > 0) {
            const sk = compileSkill({ app: initObs.app || app, title, goal: reqGoal, steps: allExecutedSteps, last_ms: driverMs });
            if (sk) { upsertSkill(sk); compiledSkillId = sk.id; }
          }
          return {
            ok: true, tier: 1.5, engine: "river-cua-system1.5", provider: llm.provider, model: llm.model,
            app: initObs.app || app, turns: turn, ms: Date.now() - tAll0,
            driver_ms: driverMs, llm_ms: llmMs, llm_calls: llmCalls,
            usage: { input_tokens: inputTokens, output_tokens: outputTokens },
            answer: finalAnswer,
            steps_executed: allExecutedSteps.length,
            compiled_skill_id: compiledSkillId,
            front_unchanged: lastFrontUnchanged,
            cursor_moved: lastCursorMoved,
            observe: currentObs,
          };
        }
      }
    }

    return {
      ok: false, tier: 1.5, engine: "river-cua-system1.5", provider: probeCfg.provider, model: probeCfg.model, escalated: true,
      error: `reached max_turns (${turnLimit}) without completion`,
      turns: turnLimit, ms: Date.now() - tAll0, driver_ms: driverMs, llm_ms: llmMs, llm_calls: llmCalls,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      history, observe: currentObs,
    };
  }

  const getEnv = () => {
    const k = typeof apiKey === "function" ? apiKey() : apiKey;
    return k && !env.OPENAI_API_KEY ? { ...env, OPENAI_API_KEY: k } : env;
  };

  return {
    cuaDo,
    listSkills,
    clearSkills,
    compileSkill,
    upsertSkill,
    getEnv,
    listProviders: () => listProviderStatus(getEnv()),
  };
}
