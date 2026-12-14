#!/usr/bin/env node
// RIVER CUA 4.0 — Deterministic Unit + Mutation Test Suite
// Covers: 9 LLM providers, System 1 compiler, Consequence Gate, P0 Hybrid Router, P1 Stream Engine (dedupe + CAPTCHA kill-switch + Batch Queue), P2 Spatial Drawing!
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDERS,
  canonicalProvider,
  resolveProviderConfig,
  listProviderStatus,
  callPlannerLLM,
} from "../lib/llm-providers.js";
import { configure } from "../lib/context.js";
import { compileSkill, matchSkillTemplate, instantiateValue } from "../lib/skill-cache.js";
import { classify, effectsData, mustApprove } from "../lib/effects.js";
import { classifySurface } from "../lib/capability-router.js";
import { hashAxState } from "../lib/closed-loop-critic.js";
import {
  CAPTCHA_GATE_RE,
  extractStructuredItems,
  listBatchQueue,
  enqueueBatchItem,
  clearBatchQueue,
} from "../lib/stream-engine.js";
import {
  proceduralDrawing,
  primitivesToPixelStrokes,
  planDrawingStrokes,
  isSimpleBareSubject,
  discoverCanvasPrep,
  getCanvasRecipe,
  saveCanvasRecipe,
  deleteCanvasRecipe,
} from "../lib/spatial-draw.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ✅ ${name}`);
}

console.log("\nRIVER CUA 4.0 — Unit & Mutation Tests\n");

// 1. Canonical provider aliases
await test("Provider aliases resolve cleanly across all 9 providers", () => {
  assert.equal(canonicalProvider("openai"), "openai");
  assert.equal(canonicalProvider("claude"), "anthropic");
  assert.equal(canonicalProvider("google"), "gemini");
  assert.equal(canonicalProvider("xai"), "grok");
  assert.equal(canonicalProvider("meta"), "muse");
  assert.equal(canonicalProvider("muse-spark"), "muse");
  assert.equal(canonicalProvider("ds"), "deepseek");
  assert.equal(canonicalProvider("or"), "openrouter");
  assert.equal(canonicalProvider("local"), "ollama");
  assert.equal(canonicalProvider("compat"), "custom");
  assert.equal(canonicalProvider("auto"), "auto");
  // Mutation test: unknown provider MUST return null
  assert.equal(canonicalProvider("nonexistent-llm-xyz"), null);
});

// 2. Auto-detection priority & Zero-Key mode
await test("Zero-Key mode returns no_provider cleanly without crashing", () => {
  const cfg = resolveProviderConfig({ env: {} });
  assert.equal(cfg.no_provider, true);
  assert.match(cfg.error, /No System 1\.5 LLM API key/);
  const list = listProviderStatus({});
  assert.equal(list.length, Object.keys(PROVIDERS).length);
  assert.equal(list.some((p) => p.active), false);
});

await test("Auto-detection respects explicit RIVER_CUA_PROVIDER & env keys", () => {
  const c1 = resolveProviderConfig({ env: { GEMINI_API_KEY: "AIza-test", OPENAI_API_KEY: "sk-test", RIVER_CUA_PROVIDER: "gemini" } });
  assert.equal(c1.provider, "gemini");
  assert.equal(c1.model, "gemini-2.5-flash");

  const c2 = resolveProviderConfig({ env: { META_API_KEY: "meta-test" } });
  assert.equal(c2.provider, "muse");
  assert.equal(c2.model, "muse-spark-1.3");
  assert.equal(c2.baseUrl, "https://api.meta.ai/v1");

  const c3 = resolveProviderConfig({ env: { XAI_API_KEY: "xai-test" } });
  assert.equal(c3.provider, "grok");
  assert.equal(c3.model, "grok-4-fast");

  const c4 = resolveProviderConfig({ env: { ANTHROPIC_API_KEY: "test-anthropic-key" } });
  assert.equal(c4.provider, "anthropic");
  assert.equal(c4.model, "claude-haiku-4-5");

  const c5 = resolveProviderConfig({ env: { OLLAMA_HOST: "http://127.0.0.1:11434" } });
  assert.equal(c5.provider, "ollama");
  assert.equal(c5.baseUrl, "http://127.0.0.1:11434/v1");

  // Mutation test: explicit provider missing key MUST return error
  const bad = resolveProviderConfig({ provider: "muse", env: {} });
  assert.equal(bad.no_provider, true);
  assert.match(bad.error, /Missing API key for provider "muse"/);
});

// 3. Wire-protocol verification for ALL 9 providers via deterministic mock fetch
const mockPlan = JSON.stringify({ status: "done", answer: "4446" });

const cases = [
  {
    id: "openai",
    env: { OPENAI_API_KEY: "sk-oai" },
    expectUrl: "https://api.openai.com/v1/responses",
    checkReq: (url, opts, body) => {
      assert.equal(opts.headers.Authorization, "Bearer sk-oai");
      assert.equal(body.text.format.type, "json_object");
      assert.equal(body.model, "gpt-5.4-mini");
    },
    resp: { output_text: mockPlan, usage: { input_tokens: 120, output_tokens: 25 }, status: "completed" },
  },
  {
    id: "anthropic",
    env: { ANTHROPIC_API_KEY: "test-anthropic-key" },
    expectUrl: "https://api.anthropic.com/v1/messages",
    checkReq: (url, opts, body) => {
      assert.equal(opts.headers["x-api-key"], "test-anthropic-key");
      assert.equal(opts.headers["anthropic-version"], "2023-06-01");
      assert.equal(body.messages[1].content, "{");
    },
    // Anthropic returns text AFTER the "{" prefill -> adapter must restore leading "{"!
    resp: { content: [{ type: "text", text: '"status":"done","answer":"4446"}' }], usage: { input_tokens: 110, output_tokens: 20 }, stop_reason: "end_turn" },
  },
  {
    id: "gemini",
    env: { GEMINI_API_KEY: "test-gemini-key" },
    expectUrl: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    checkReq: (url, opts, body) => {
      assert.equal(opts.headers["x-goog-api-key"], "test-gemini-key");
      assert.equal(url.includes("test-gemini-key"), false, "Gemini key must NEVER leak in URL query string");
      assert.equal(body.generationConfig.responseMimeType, "application/json");
    },
    resp: { candidates: [{ content: { parts: [{ text: mockPlan }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 130, candidatesTokenCount: 22 } },
  },
  {
    id: "grok",
    env: { XAI_API_KEY: "xai-key" },
    expectUrl: "https://api.x.ai/v1/chat/completions",
    checkReq: (url, opts, body) => {
      assert.equal(opts.headers.Authorization, "Bearer xai-key");
      assert.equal(body.model, "grok-4-fast");
      assert.equal(body.response_format.type, "json_object");
    },
    resp: { choices: [{ message: { content: mockPlan }, finish_reason: "stop" }], usage: { prompt_tokens: 140, completion_tokens: 18 } },
  },
  {
    id: "muse",
    env: { META_API_KEY: "meta-key" },
    expectUrl: "https://api.meta.ai/v1/chat/completions",
    checkReq: (url, opts, body) => {
      assert.equal(opts.headers.Authorization, "Bearer meta-key");
      assert.equal(body.model, "muse-spark-1.3");
      assert.equal(body.response_format.type, "json_object");
    },
    resp: { choices: [{ message: { content: mockPlan }, finish_reason: "stop" }], usage: { prompt_tokens: 150, completion_tokens: 19 } },
  },
  {
    id: "deepseek",
    env: { DEEPSEEK_API_KEY: "ds-key" },
    expectUrl: "https://api.deepseek.com/v1/chat/completions",
    checkReq: (url, opts, body) => { assert.equal(body.model, "deepseek-chat"); },
    resp: { choices: [{ message: { content: mockPlan }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 15 } },
  },
  {
    id: "openrouter",
    env: { OPENROUTER_API_KEY: "or-key" },
    expectUrl: "https://openrouter.ai/api/v1/chat/completions",
    checkReq: (url, opts, body) => { assert.equal(opts.headers["X-Title"], "RIVER CUA 4.5"); },
    resp: { choices: [{ message: { content: mockPlan }, finish_reason: "stop" }], usage: { prompt_tokens: 105, completion_tokens: 16 } },
  },
  {
    id: "ollama",
    env: { OLLAMA_HOST: "http://127.0.0.1:11434" },
    expectUrl: "http://127.0.0.1:11434/v1/chat/completions",
    checkReq: (url, opts, body) => { assert.equal(body.model, "qwen2.5:7b"); },
    resp: { choices: [{ message: { content: mockPlan }, finish_reason: "stop" }], usage: { prompt_tokens: 90, completion_tokens: 14 } },
  },
  {
    id: "custom",
    env: { RIVER_CUA_BASE_URL: "https://llm.example.test/v1", RIVER_CUA_API_KEY: "cust-k", RIVER_CUA_MODEL: "my-fast-llm" },
    expectUrl: "https://llm.example.test/v1/chat/completions",
    checkReq: (url, opts, body) => { assert.equal(body.model, "my-fast-llm"); assert.equal(opts.headers.Authorization, "Bearer cust-k"); },
    resp: { choices: [{ message: { content: mockPlan }, finish_reason: "stop" }], usage: { prompt_tokens: 80, completion_tokens: 12 } },
  },
];

for (const c of cases) {
  await test(`Wire protocol & response parsing: ${c.id}`, async () => {
    const config = resolveProviderConfig({ provider: c.id, env: c.env });
    assert.equal(config.error, undefined);
    let called = 0;
    const mockFetch = async (url, opts) => {
      called++;
      assert.equal(url, c.expectUrl);
      c.checkReq(url, opts, JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => c.resp };
    };
    const res = await callPlannerLLM({ config, systemPrompt: "SYS", userPayload: "USER JSON", fetchImpl: mockFetch });
    assert.equal(called, 1);
    assert.equal(res.provider, c.id);
    assert.deepEqual(JSON.parse(res.text), { status: "done", answer: "4446" });
    assert.ok(res.usage.input_tokens > 0);
  });
}

// 4. Mutation test: HTTP 500 & fallback retry when response_format rejected
await test("Mutation: HTTP 500 rejects loudly (never silent pass)", async () => {
  const config = resolveProviderConfig({ provider: "muse", env: { META_API_KEY: "meta-k" } });
  const failFetch = async () => ({ ok: false, status: 500, json: async () => ({ error: { message: "upstream boom" } }) });
  await assert.rejects(
    () => callPlannerLLM({ config, systemPrompt: "S", userPayload: "U", fetchImpl: failFetch }),
    /FastPlanner\[muse\] HTTP 500: upstream boom/
  );
});

await test("Fallback: Ollama retries cleanly without response_format if 400 rejected", async () => {
  const config = resolveProviderConfig({ provider: "ollama", env: { OLLAMA_HOST: "http://127.0.0.1:11434" } });
  let calls = 0;
  const retryFetch = async (_u, opts) => {
    calls++;
    const body = JSON.parse(opts.body);
    if (calls === 1) {
      assert.ok(body.response_format);
      return { ok: false, status: 400, json: async () => ({ error: { message: "response_format json_object unsupported" } }) };
    }
    assert.equal(body.response_format, undefined);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: mockPlan } }] }) };
  };
  const r = await callPlannerLLM({ config, systemPrompt: "S", userPayload: "U", fetchImpl: retryFetch });
  assert.equal(calls, 2);
  assert.deepEqual(JSON.parse(r.text), { status: "done", answer: "4446" });
});

// 5. System 1 compiler tests (digits before period, shared anchors, brittle element_index guard)
await test("System 1 compiles 3-equation Calculator including period-terminated digits & replays unseen", () => {
  const goal = "Perform 3 calculations: (1) 125 + 375 then * 14, (2) 9876 - 4321, (3) 345 * 67. Done.";
  const steps = [
    { click: { labels: ["All Clear", "1", "2", "5", "Add", "3", "7", "5", "Equals", "Multiply", "1", "4", "Equals"] } },
    { click: { labels: ["All Clear", "9", "8", "7", "6", "Subtract", "4", "3", "2", "1", "Equals"] } },
    { click: { labels: ["All Clear", "3", "4", "5", "Multiply", "6", "7", "Equals"] } },
  ];
  const sk = compileSkill({ app: "Calculator", goal, steps });
  assert.ok(sk);
  assert.equal(sk.params.length, 7);
  const unseen = "Perform 3 calculations: (1) 250 + 150 then * 12, (2) 8642 - 3121, (3) 234 * 56. Done.";
  const matched = matchSkillTemplate(sk, unseen);
  assert.deepEqual(matched, { p1: "250", p2: "150", p3: "12", p4: "8642", p5: "3121", p6: "234", p7: "56" });
  const inst = instantiateValue(sk.steps, matched);
  assert.deepEqual(inst[2].click.labels, ["All Clear", "2", "3", "4", "Multiply", "5", "6", "Equals"]);
});

await test("System 1 shares scroll/near anchor across buttons and rejects brittle element_index", () => {
  const goal = 'Type "GPU" into "Search posts", click Approve on "Post #21", reply "@lan ok" on "Post #21".';
  const steps = [
    { type: { label: "Search posts", text: "GPU", replace: true } },
    { scroll_until: { text: "Post #21", direction: "down" } },
    { click: { label: "Approve Post #21", role: "button", near: "Post #21" } },
    { type: { role: "textarea", near: "Post #21", text: "@lan ok" } },
  ];
  const sk = compileSkill({ app: "PulseDesk", goal, steps });
  assert.ok(sk);
  const vals = matchSkillTemplate(sk, 'Type "Metal" into "Search posts", click Approve on "Post #12", reply "@huy done" on "Post #12".');
  assert.equal(vals.p1, "Metal");
  assert.equal(vals.p3, "Post #12");
  assert.equal(vals.p4, "@huy done");

  // Mutation test: numeric element_index MUST NOT compile into System 1
  const bad = compileSkill({ app: "PulseDesk", goal: "Click button", steps: [{ click: { element_index: 42 } }] });
  assert.equal(bad, null);
});

// 6. Consequence gate security boundary test
await test("Consequence gate hard-blocks password fields & gates destructive/external actions", () => {
  const tmp = mkdtempSync(join(tmpdir(), "river-cua-unit-"));
  try {
    configure({ agentDir: tmp, templateDir: join(process.cwd(), "templates") });
    const data = effectsData();
    const sec = classify(data, { op: "type", role: "AXSecureTextField", app: "Safari" });
    assert.equal(sec.level, "secret");
    const del = classify(data, { op: "click", label: "Delete", role: "AXButton", app: "Finder" });
    assert.equal(mustApprove(del.level), true);
    const calc = classify(data, { op: "click", label: "Equals", role: "AXButton", app: "Calculator" });
    assert.equal(mustApprove(calc.level), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 7. P0 Hybrid Capability Router tests (Vietnamese + English Unicode-safe routing!)
await test("P0 Hybrid Router classifies canvas_spatial, stream_scroll, swarm_parallel, vision_fallback, & ax_ui", () => {
  assert.equal(classifySurface({ app: "Freeform", goal: "vẽ một con mèo" }).lane, "canvas_spatial");
  assert.equal(classifySurface({ app: "UnknownPad", goal: "vẽ một con mèo" }).lane, "canvas_spatial");
  assert.equal(classifySurface({ app: "Chrome", goal: "cuộn liên tục để xem xu hướng và đọc hết comment" }).lane, "stream_scroll");
  assert.equal(classifySurface({ app: "TextEdit", goal: "viết 10 cửa sổ cùng lúc" }).lane, "swarm_parallel");
  assert.equal(classifySurface({ jobs: [{ app: "TextEdit" }, { app: "Notes" }] }).lane, "swarm_parallel");
  assert.equal(classifySurface({ app: "Calculator", goal: "compute 247 * 18" }).lane, "ax_ui");
  // Mutation test: sparse opaque window with no WebArea MUST route to vision_fallback
  assert.equal(
    classifySurface({ app: "MysteryGL", goal: "click red button", observe: { elements: [{ role: "AXWindow" }] } }).lane,
    "vision_fallback"
  );
  // Mutation test: Freeform toolbar rename/export stays in ax_ui (NOT hijacked into canvas_spatial)
  assert.equal(
    classifySurface({
      app: "Freeform",
      goal: "đổi tên bảng này",
      observe: {
        elements: [
          { role: "AXButton", label: "Rename" },
          { role: "AXButton", label: "Share" },
          { role: "AXButton", label: "Sticky Note" },
          { role: "AXButton", label: "Shapes" },
          { role: "AXButton", label: "Text Box" },
          { role: "AXButton", label: "Draw" },
          { role: "AXButton", label: "Zoom In" },
        ],
      },
    }).lane,
    "ax_ui"
  );
});

// 8. P0 Closed-Loop Critic AX state hashing
await test("P0 Closed-Loop Critic hashAxState detects subtle state mutations", () => {
  const h1 = hashAxState([{ role: "AXStaticText", label: "", value: "100" }], ["100"]);
  const h2 = hashAxState([{ role: "AXStaticText", label: "", value: "100" }], ["100"]);
  const h3 = hashAxState([{ role: "AXStaticText", label: "", value: "101" }], ["101"]);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

// 9. P1 Continuous Stream Engine: structured extraction, dedupe, CAPTCHA kill-switch, & Batch Queue
await test("P1 Stream Engine extracts structured cards, deduplicates nested headings, & triggers CAPTCHA kill-switch", () => {
  const els = [
    { role: "AXGroup", label: "Post #11: HOT-TREND Review", frame: { x: 0, y: 20, w: 300, h: 120 } },
    { role: "AXHeading", label: "Post #11: HOT-TREND Review", frame: { x: 10, y: 24, w: 280, h: 20 } },
    { role: "AXStaticText", value: "Khách hỏi combo gấp", frame: { x: 10, y: 50, w: 280, h: 20 } },
    { role: "AXButton", label: "Like 11", frame: { x: 10, y: 80, w: 60, h: 24 } },
    { role: "AXButton", label: "Reply 11", frame: { x: 80, y: 80, w: 60, h: 24 } },
    { role: "AXGroup", label: "Post #12: Normal Update", frame: { x: 0, y: 150, w: 300, h: 120 } },
    { role: "AXStaticText", value: "Nội dung thường", frame: { x: 10, y: 180, w: 280, h: 20 } },
  ];
  const items = extractStructuredItems(els);
  assert.equal(items.length, 2, "Nested AXGroup + identical AXHeading must deduplicate into 1 card");
  assert.equal(items[0].anchor, "Post #11");
  assert.deepEqual(items[0].buttons, ["Like 11", "Reply 11"]);
  assert.match(items[0].body, /Khách hỏi combo gấp/);

  // Non-negotiable CAPTCHA / anti-bot kill-switch (English & Vietnamese)
  assert.equal(CAPTCHA_GATE_RE.test("Please complete this CAPTCHA to verify you are human"), true);
  assert.equal(CAPTCHA_GATE_RE.test("Cloudflare Turnstile security check"), true);
  assert.equal(CAPTCHA_GATE_RE.test("Vui lòng xác minh bạn là người trước khi tiếp tục"), true);
  assert.equal(CAPTCHA_GATE_RE.test("Hệ thống bảo vệ chống bot"), true);
  assert.equal(CAPTCHA_GATE_RE.test("Normal Vietnamese food review post"), false);

  // Batch Governance Queue dedupe + filter + clear
  const tmp = mkdtempSync(join(tmpdir(), "river-cua-queue-"));
  try {
    configure({ agentDir: tmp, templateDir: join(process.cwd(), "templates") });
    const a1 = enqueueBatchItem({ app: "TikTok", dedupe_key: "k1", mode: "reply", text: "Hello" });
    const dup = enqueueBatchItem({ app: "TikTok", dedupe_key: "k1", mode: "reply", text: "Hello" });
    const a2 = enqueueBatchItem({ app: "Slack", dedupe_key: "k2", mode: "reply", text: "Hi" });
    assert.ok(a1 && a2);
    assert.equal(dup, null, "Pending duplicate dedupe_key must not double-enqueue");
    assert.equal(listBatchQueue({ app: "TikTok" }).length, 1);
    assert.equal(listBatchQueue({}).length, 2);
    clearBatchQueue({ app: "TikTok" });
    assert.equal(listBatchQueue({}).length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 10. P2 Spatial & Motor Drawing Intelligence: procedural vector library & tessellation bounds
await test("P2 Spatial Drawing tessellates procedural shapes safely inside canvas_box & avoids 0px circle collapse", async () => {
  const box = { x: 40, y: 50, w: 300, h: 200 };
  for (const subj of ["cat", "house", "sun", "tree", "star", "rocket", "heart", "fish", "crown", "flower", "con mèo"]) {
    const plan = await planDrawingStrokes({ subject: subj, box, use_llm: false });
    assert.ok(plan.strokes.length >= 1, `Expected strokes for ${subj}`);
    for (const st of plan.strokes) {
      assert.ok(st.length >= 2);
      // Every point must remain inside canvas_box bounds
      for (const [x, y] of st) {
        assert.ok(x >= box.x && x <= box.x + box.w, `x=${x} out of box for ${subj}`);
        assert.ok(y >= box.y && y <= box.y + box.h, `y=${y} out of box for ${subj}`);
      }
      // First and last point must not collapse to identical pixel (guards AppKit coalescing!)
      const first = st[0], last = st[st.length - 1];
      assert.ok(first[0] !== last[0] || first[1] !== last[1], `Stroke start===end collapse detected in ${subj}`);
    }
  }
  const catPrims = proceduralDrawing("một con mèo");
  assert.ok(catPrims.length >= 10);
  const custom = primitivesToPixelStrokes([{ type: "bezier", points: [[0.1, 0.5], [0.3, 0.1], [0.7, 0.9], [0.9, 0.5]] }], box);
  assert.equal(custom.length, 1);
  assert.ok(custom[0].length >= 10);
});

// 11. Anti-hardcode gate + Smart Bare vs Composite Spatial Artist routing
await test("Anti-hardcode gate: spatial-draw.js contains ZERO app-specific prep hardcodes & routes rich prompts to LLM", async () => {
  const src = readFileSync(join(process.cwd(), "lib", "spatial-draw.js"), "utf8");
  assert.equal(/prepareFreeform|All Boards|Drawing Tools|New Board/i.test(src), false, "spatial-draw.js must NOT hardcode app-specific names/menus/buttons!");

  // Bare noun -> fast procedural; rich composite scene -> Multi-LLM Spatial Artist!
  assert.equal(isSimpleBareSubject("vẽ một con mèo"), true);
  assert.equal(isSimpleBareSubject("draw a house"), true);
  assert.equal(isSimpleBareSubject("vẽ con mèo đội mũ phi hành gia ngồi trên nóc nhà"), false);
  assert.equal(isSimpleBareSubject("architecture diagram with 3 microservices"), false);

  let llmCalled = 0;
  const mockFetch = async () => {
    llmCalled++;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ strokes: [{ type: "rect", x: 0.2, y: 0.2, w: 0.6, h: 0.5 }] }) } }],
        usage: { prompt_tokens: 80, completion_tokens: 30 },
      }),
    };
  };
  const richPlan = await planDrawingStrokes({
    subject: "vẽ con mèo đội mũ phi hành gia ngồi trên nóc nhà",
    box: { x: 40, y: 50, w: 300, h: 200 },
    use_llm: "auto",
    provider: "grok",
    env: { XAI_API_KEY: "xai-test" },
    fetchImpl: mockFetch,
  });
  assert.equal(llmCalled, 1, "Rich composite scene must invoke Multi-LLM Spatial Artist, NOT static procedural cat!");
  assert.match(richPlan.source, /^llm:grok/);
});

// 12. Universal System 1.5 Surface Discovery + Persistent System 1 Canvas Recipe Cache
await test("P2 Universal Canvas Discovery works on arbitrary unseen app & caches recipe by bundleId", async () => {
  const unseenSurface = {
    windows: [
      { window_id: 901, title: "Thư viện bản vẽ", frame: { x: 0, y: 0, w: 1000, h: 700 }, minimized: false },
      { window_id: 902, title: "Bản phác thảo 1", frame: { x: 40, y: 40, w: 960, h: 680 }, minimized: false },
    ],
    controls: [
      { role: "AXList", label: "Boards" },
      { role: "AXButton", label: "Bản phác thảo 1" },
    ],
    menus: ["File > New Sketch", "View > Zoom In"],
  };

  // Zero-key generic fallback discovers switching from gallery list to open document window (ZERO app names!)
  const zeroKeyRes = await discoverCanvasPrep({ app: "UnknownDrawVN", pid: 9999, windowId: 901, surface: unseenSurface, env: {} });
  assert.equal(zeroKeyRes.is_gallery_window, true);
  assert.equal(zeroKeyRes.target_window_id, 902);
  assert.equal(zeroKeyRes.source, "generic_ax_heuristic");

  // LLM-powered discovery on an unseen app with a Vietnamese pen toggle
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            is_gallery_window: false,
            gallery_title: null,
            target_window_id: null,
            open_canvas_steps: [],
            tool_steps: [{ op: "press_if_off", label: "Công cụ vẽ tay", role: "AXCheckBox" }],
            pen_already_active: false,
            reason: "Enable Vietnamese drawing toggle checkbox",
          }),
        },
      }],
      usage: { prompt_tokens: 120, completion_tokens: 45 },
    }),
  });
  const llmRes = await discoverCanvasPrep({
    app: "SuperSketchVN",
    pid: 9999,
    windowId: 902,
    surface: {
      windows: [{ window_id: 902, title: "Bản phác thảo 1" }],
      controls: [{ role: "AXCheckBox", label: "Công cụ vẽ tay", value: "0" }],
      menus: ["Tệp > Bản mới"],
    },
    provider: "grok",
    env: { XAI_API_KEY: "xai-test" },
    fetchImpl: mockFetch,
  });
  assert.equal(llmRes.tool_steps[0].op, "press_if_off");
  assert.equal(llmRes.tool_steps[0].label, "Công cụ vẽ tay");
  assert.match(llmRes.source, /^llm:grok/);

  // Recipe cache CRUD + invalidation
  const tmp = mkdtempSync(join(tmpdir(), "river-cua-recipes-"));
  try {
    configure({ agentDir: tmp, templateDir: join(process.cwd(), "templates") });
    assert.equal(getCanvasRecipe("com.example.supersketch"), null);
    const saved = saveCanvasRecipe("com.example.supersketch", { app: "SuperSketchVN", tool_steps: llmRes.tool_steps, preferred_lane: "skylight_background" });
    assert.equal(saved.hits, 1);
    assert.equal(getCanvasRecipe("com.example.supersketch").tool_steps[0].label, "Công cụ vẽ tay");
    assert.equal(deleteCanvasRecipe("com.example.supersketch"), true);
    assert.equal(getCanvasRecipe("com.example.supersketch"), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nALL ${passed} UNIT & MUTATION TESTS PASSED!\n`);
