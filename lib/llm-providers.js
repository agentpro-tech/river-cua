// RIVER CUA 3.0 — Multi-LLM Fast Planner Provider Adapter (zero external dependencies, pure fetch).
// Supports: OpenAI (gpt-5.4-mini), Anthropic Claude (claude-haiku-4-5), Google Gemini (gemini-2.5-flash / gemini-3-flash),
// xAI Grok (grok-4-fast), Meta Muse (muse-spark-1.3), DeepSeek, OpenRouter, Ollama (local/free), and any OpenAI-compatible endpoint.
// Zero-key mode: when no API key is configured, System 1 cache + System 2 host-LLM tools still work 100% natively!

export const PROVIDERS = {
  openai: {
    id: "openai",
    name: "OpenAI",
    aliases: ["oai", "gpt", "chatgpt"],
    envKeys: ["OPENAI_API_KEY"],
    defaultModel: "gpt-5.4-mini",
    defaultBaseUrl: "https://api.openai.com/v1",
    protocol: "openai-responses",
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic Claude",
    aliases: ["claude"],
    envKeys: ["ANTHROPIC_API_KEY"],
    defaultModel: "claude-haiku-4-5",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    protocol: "anthropic-messages",
  },
  gemini: {
    id: "gemini",
    name: "Google Gemini",
    aliases: ["google", "google-gemini"],
    envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    defaultModel: "gemini-2.5-flash",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    protocol: "gemini-generate",
  },
  grok: {
    id: "grok",
    name: "xAI Grok",
    aliases: ["xai"],
    envKeys: ["XAI_API_KEY", "GROK_API_KEY"],
    defaultModel: "grok-4-fast",
    defaultBaseUrl: "https://api.x.ai/v1",
    protocol: "openai-chat",
  },
  muse: {
    id: "muse",
    name: "Meta Muse",
    aliases: ["meta", "meta-muse", "muse-spark"],
    envKeys: ["META_API_KEY", "MUSE_API_KEY", "MODEL_API_KEY"],
    defaultModel: "muse-spark-1.3",
    defaultBaseUrl: "https://api.meta.ai/v1",
    protocol: "openai-chat",
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    aliases: ["ds"],
    envKeys: ["DEEPSEEK_API_KEY"],
    defaultModel: "deepseek-chat",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    protocol: "openai-chat",
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    aliases: ["or"],
    envKeys: ["OPENROUTER_API_KEY"],
    defaultModel: "google/gemini-2.5-flash",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    protocol: "openai-chat",
    extraHeaders: { "HTTP-Referer": "https://github.com/agentpro-tech/river-cua", "X-Title": "RIVER CUA 4.5" },
  },
  ollama: {
    id: "ollama",
    name: "Ollama (Local / Free)",
    aliases: ["local"],
    envKeys: ["OLLAMA_HOST"],
    defaultModel: "qwen2.5:7b",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    protocol: "openai-chat",
    keyOptional: true,
  },
  custom: {
    id: "custom",
    name: "Custom OpenAI-Compatible",
    aliases: ["compat", "openai-compatible", "litellm", "lmstudio", "vllm", "groq", "together", "mistral"],
    envKeys: ["RIVER_CUA_BASE_URL"],
    defaultModel: "gpt-4o-mini",
    defaultBaseUrl: "",
    protocol: "openai-chat",
    keyOptional: true,
  },
};

const AUTO_ORDER = ["openai", "anthropic", "gemini", "grok", "muse", "deepseek", "openrouter", "ollama"];

export function canonicalProvider(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "auto") return "auto";
  if (PROVIDERS[s]) return s;
  for (const p of Object.values(PROVIDERS)) {
    if ((p.aliases || []).includes(s)) return p.id;
  }
  return null;
}

function readEnvKey(env, names = []) {
  for (const k of names) {
    const v = env?.[k];
    if (typeof v === "string" && v.trim()) return { envVar: k, value: v.trim() };
  }
  return { envVar: null, value: "" };
}

export function listProviderStatus(env = process.env) {
  const explicit = canonicalProvider(env.RIVER_CUA_PROVIDER);
  const active = resolveProviderConfig({ env });
  return Object.values(PROVIDERS).map((p) => {
    const found = readEnvKey(env, p.envKeys);
    const configured = p.id === "ollama"
      ? Boolean(env.OLLAMA_HOST || explicit === "ollama")
      : p.id === "custom"
        ? Boolean(env.RIVER_CUA_BASE_URL)
        : Boolean(found.value);
    return {
      id: p.id,
      name: p.name,
      configured,
      active: active?.provider === p.id,
      env_vars: p.envKeys,
      matched_env: found.envVar,
      default_model: p.defaultModel,
      base_url: p.defaultBaseUrl || env.RIVER_CUA_BASE_URL || "(set RIVER_CUA_BASE_URL)",
      protocol: p.protocol,
    };
  });
}

export function resolveProviderConfig({ provider = null, model = null, apiKey = null, baseUrl = null, tier = null, env = process.env } = {}) {
  const reqProv = canonicalProvider(provider || env.RIVER_CUA_PROVIDER || "auto");
  if (reqProv === null) {
    return { error: `Unknown LLM provider "${provider || env.RIVER_CUA_PROVIDER}". Supported: ${Object.keys(PROVIDERS).join(", ")}` };
  }

  let chosen = null;
  if (reqProv !== "auto") {
    chosen = PROVIDERS[reqProv];
  } else if (baseUrl || env.RIVER_CUA_BASE_URL) {
    chosen = PROVIDERS.custom;
  } else {
    for (const id of AUTO_ORDER) {
      const p = PROVIDERS[id];
      if (id === "ollama") {
        if (env.OLLAMA_HOST) { chosen = p; break; }
      } else if (readEnvKey(env, p.envKeys).value) {
        chosen = p;
        break;
      }
    }
  }

  if (!chosen) {
    return {
      no_provider: true,
      error: "No System 1.5 LLM API key configured (set OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, XAI_API_KEY, META_API_KEY, DEEPSEEK_API_KEY, OPENROUTER_API_KEY, or OLLAMA_HOST). System 1 cached skills & System 2 host-LLM tools still work without any key.",
    };
  }

  const keyFromArg = typeof apiKey === "function" ? apiKey() : apiKey;
  const envKey = readEnvKey(env, chosen.envKeys).value;
  const resolvedKey = String(keyFromArg || env.RIVER_CUA_API_KEY || (chosen.id === "ollama" ? (env.OLLAMA_API_KEY || "ollama") : envKey) || "").trim();

  if (!resolvedKey && !chosen.keyOptional) {
    return {
      no_provider: true,
      provider: chosen.id,
      error: `Missing API key for provider "${chosen.id}" (set ${chosen.envKeys.join(" or ")})`,
    };
  }

  let resolvedBase = baseUrl || env.RIVER_CUA_BASE_URL || "";
  if (!resolvedBase) {
    if (chosen.id === "ollama") {
      const h = String(env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/+$/, "");
      resolvedBase = h.endsWith("/v1") ? h : `${h}/v1`;
    } else {
      const envBaseOverride = env[`RIVER_CUA_${chosen.id.toUpperCase()}_BASE_URL`];
      resolvedBase = envBaseOverride || chosen.defaultBaseUrl;
    }
  }
  resolvedBase = String(resolvedBase).replace(/\/+$/, "");
  if (!resolvedBase) {
    return { error: `Provider "${chosen.id}" requires RIVER_CUA_BASE_URL` };
  }

  const resolvedModel = String(
    model ||
    env.RIVER_CUA_FAST_MODEL ||
    env.RIVER_CUA_MODEL ||
    chosen.defaultModel
  ).trim();

  const resolvedTier = tier !== undefined && tier !== null
    ? tier
    : (chosen.id === "openai" ? (env.RIVER_CUA_FAST_TIER ?? "priority") : null);

  return {
    provider: chosen.id,
    providerName: chosen.name,
    protocol: chosen.protocol,
    model: resolvedModel,
    apiKey: resolvedKey,
    baseUrl: resolvedBase,
    tier: resolvedTier,
    extraHeaders: chosen.extraHeaders || {},
  };
}

function extractOpenAIResponsesText(res) {
  if (typeof res?.output_text === "string" && res.output_text.trim()) return res.output_text.trim();
  return (res?.output || [])
    .filter((o) => o.type === "message")
    .flatMap((o) => o.content || [])
    .map((c) => c.text || "")
    .join("")
    .trim();
}

function extractChatText(res) {
  const content = res?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) return content.map((c) => c?.text || "").join("").trim();
  return "";
}

export async function callPlannerLLM({
  config,
  systemPrompt,
  userPayload,
  effort = "none",
  maxTokens = 1600,
  timeoutMs = 30_000,
  fetchImpl = globalThis.fetch,
}) {
  if (!config || config.error) throw new Error(config?.error || "Invalid LLM provider configuration");
  const t0 = Date.now();
  const { provider, protocol, model, apiKey, baseUrl, tier, extraHeaders } = config;

  // 1. OpenAI Responses API
  if (protocol === "openai-responses") {
    const url = `${baseUrl}/responses`;
    const body = {
      model,
      instructions: systemPrompt,
      input: [{ role: "user", content: [{ type: "input_text", text: userPayload }] }],
      reasoning: { effort },
      text: { format: { type: "json_object" } },
      max_output_tokens: maxTokens,
      ...(tier ? { service_tier: tier } : {}),
    };
    const send = async (payload) => {
      const r = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...extraHeaders },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = await r.json().catch(() => ({}));
      return { r, j };
    };
    let { r, j } = await send(body);
    if (!r.ok && tier && r.status === 400 && /service_tier/i.test(JSON.stringify(j))) {
      delete body.service_tier;
      ({ r, j } = await send(body));
    }
    if (!r.ok && r.status === 400 && /reasoning|effort/i.test(JSON.stringify(j))) {
      delete body.reasoning;
      ({ r, j } = await send(body));
    }
    if (!r.ok) throw new Error(`FastPlanner[${provider}] HTTP ${r.status}: ${String(j?.error?.message || JSON.stringify(j)).slice(0, 200)}`);
    return {
      text: extractOpenAIResponsesText(j),
      usage: { input_tokens: j.usage?.input_tokens || 0, output_tokens: j.usage?.output_tokens || 0 },
      ms: Date.now() - t0,
      model,
      provider,
      status: j.status || "completed",
      incomplete: j.incomplete_details || null,
    };
  }

  // 2. Anthropic Claude Messages API (uses "{" prefill for strict JSON output!)
  if (protocol === "anthropic-messages") {
    const url = `${baseUrl}/messages`;
    const body = {
      model,
      max_tokens: maxTokens,
      temperature: 0.1,
      system: systemPrompt,
      messages: [
        { role: "user", content: userPayload },
        { role: "assistant", content: "{" },
      ],
    };
    const r = await fetchImpl(url, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`FastPlanner[${provider}] HTTP ${r.status}: ${String(j?.error?.message || JSON.stringify(j)).slice(0, 200)}`);
    const raw = (j.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("");
    const text = raw.trimStart().startsWith("{") ? raw.trim() : `{${raw}`.trim();
    return {
      text,
      usage: { input_tokens: j.usage?.input_tokens || 0, output_tokens: j.usage?.output_tokens || 0 },
      ms: Date.now() - t0,
      model,
      provider,
      status: j.stop_reason || "end_turn",
      incomplete: j.stop_reason === "max_tokens" ? { reason: "max_tokens" } : null,
    };
  }

  // 3. Google Gemini generateContent API (native JSON mode, header API key)
  if (protocol === "gemini-generate") {
    const cleanModel = model.replace(/^models\//, "");
    const url = `${baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`;
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPayload }] }],
      generationConfig: {
        responseMimeType: "application/json",
        maxOutputTokens: maxTokens,
        temperature: 0.1,
      },
    };
    const r = await fetchImpl(url, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`FastPlanner[${provider}] HTTP ${r.status}: ${String(j?.error?.message || JSON.stringify(j)).slice(0, 200)}`);
    const cand = j.candidates?.[0] || {};
    const text = (cand.content?.parts || []).map((p) => p.text || "").join("").trim();
    return {
      text,
      usage: {
        input_tokens: j.usageMetadata?.promptTokenCount || 0,
        output_tokens: j.usageMetadata?.candidatesTokenCount || 0,
      },
      ms: Date.now() - t0,
      model: cleanModel,
      provider,
      status: cand.finishReason || "STOP",
      incomplete: cand.finishReason === "MAX_TOKENS" ? { reason: "max_tokens" } : null,
    };
  }

  // 4. OpenAI-Compatible Chat Completions (xAI Grok, Meta Muse, DeepSeek, OpenRouter, Ollama, Custom)
  const url = `${baseUrl}/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...extraHeaders,
  };
  const body = {
    model,
    temperature: 0.1,
    max_tokens: maxTokens,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPayload },
    ],
  };
  let r = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  let j = await r.json().catch(() => ({}));
  // Some custom/local models reject response_format: json_object -> retry cleanly without it
  if (!r.ok && r.status === 400 && /response_format|json_object/i.test(JSON.stringify(j))) {
    delete body.response_format;
    r = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    j = await r.json().catch(() => ({}));
  }
  if (!r.ok) throw new Error(`FastPlanner[${provider}] HTTP ${r.status}: ${String(j?.error?.message || JSON.stringify(j)).slice(0, 200)}`);
  return {
    text: extractChatText(j),
    usage: {
      input_tokens: j.usage?.prompt_tokens || j.usage?.input_tokens || 0,
      output_tokens: j.usage?.completion_tokens || j.usage?.output_tokens || 0,
    },
    ms: Date.now() - t0,
    model: j.model || model,
    provider,
    status: j.choices?.[0]?.finish_reason || "stop",
    incomplete: j.choices?.[0]?.finish_reason === "length" ? { reason: "max_tokens" } : null,
  };
}
