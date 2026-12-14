#!/usr/bin/env node
// RIVER CUA 4.5 — Standalone Cross-Platform Computer Use MCP Server & CLI
// RIVER = Realtime Intelligence, Vision, Execution, Reasoning
//
// Usage:
//   river-cua mcp                                 Start standalone MCP server over stdio (Claude Desktop, Claude Code, Codex, Cursor, Windsurf, Gemini CLI, Antigravity)
//   river-cua doctor [--json]                     Diagnose platform engines (macOS Swift AX/SkyLight, Windows UIA/Win32), permissions, and LLM providers
//   river-cua providers [--json]                  List all 9 supported System 1.5 LLM providers
//   river-cua setup <client> [--write]            Print/install MCP config (claude-code | claude-desktop | codex | cursor | windsurf | antigravity | gemini-cli)
//   river-cua skills [list|clear [app]]           Inspect or clear compiled System 1 parameterized skills
//   river-cua build                               Compile native engine for current OS (macOS Swift + ObjC, or Windows .NET C#)
//   echo '{"app":"Calculator"}' | river-cua call cua_observe
//
// Remote Host Proxy Mode: set RIVER_CUA_URL=http://127.0.0.1:5959 (or pass --host <url>) to forward all MCP/CLI calls to a central host.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { listProviderStatus } from "../lib/llm-providers.js";
import { createStandaloneRuntime } from "../server/standalone-runtime.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "4.5.0";

// Parse optional global --host flag
const rawArgs = process.argv.slice(2);
let hostUrl = process.env.RIVER_CUA_URL || "";
const argv = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === "--host" && rawArgs[i + 1]) { hostUrl = rawArgs[++i]; continue; }
  argv.push(rawArgs[i]);
}

const keyFile = () => process.env.RIVER_CUA_KEY_FILE || join(homedir(), ".config", "river-cua", `${process.env.RIVER_CUA_AGENT || "agent"}.key`);
const hostKey = () => {
  if (process.env.RIVER_CUA_KEY) return process.env.RIVER_CUA_KEY.trim();
  try { return readFileSync(keyFile(), "utf8").trim(); } catch { return ""; }
};
const hostHeaders = () => ({ "Content-Type": "application/json", Authorization: `Bearer ${hostKey()}` });

export const TOOLS = [
  {
    name: "cua_observe",
    description: "RIVER CUA 4.5: Read one window of a macOS app (0 focus steal via Accessibility + local Vision OCR), a Windows app natively on Windows or remotely via `app: 'win:<host>:<app>'` (UIAutomation + PrintWindow), or an Android device via `app: 'android:<serial>'` (UIAutomator XML). Supports ROI-cropped Vision OCR (`roi`, `group_blocks`), `<2ms` Live AX Shadow Tree (`delta:true`), and background window screenshots (`image:true`).",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Target app name / bundle ID / pid:<num>, OR 'win:<host>[:<app>]' for Windows, OR 'android[:<serial>]' for Android ADB (empty = frontmost app)" },
        title: { type: "string", description: "Optional window title filter when an app has multiple windows" },
        window_id: { type: "number", description: "Optional explicit macOS window_id or Windows HWND for multi-window isolation" },
        query: { type: "string", description: "Filter controls/OCR texts whose label/value contains this text" },
        max_elements: { type: "number", description: "Max AX/UIA elements to inspect (default 500)" },
        image: { type: "boolean", description: "Capture background window screenshot instead of AX/OCR tree" },
        full_screen: { type: "boolean", description: "For Windows screenshot capture (`image:true`): capture full virtual desktop" },
        ocr: { type: "boolean", description: "Force local Vision OCR with clickable coordinates (0 focus steal)" },
        accurate: { type: "boolean", description: "Vision OCR accuracy mode (default true)" },
        include_icons: { type: "boolean", description: "Detect compact unlabeled clickable icons (AXVisualIcon) alongside OCR text (default true)" },
        include_panels: { type: "boolean", description: "Check macOS XPC Open/Save panels (default true; auto-false on ROI OCR)" },
        min_confidence: { type: "number", description: "Minimum OCR confidence threshold (default 0.25)" },
        roi: { type: "array", items: { type: "number" }, description: "Normalized Vision OCR crop [rx, ry, rw, rh] in [0..1] for 3-4x faster focused reading" },
        group_blocks: { type: "boolean", description: "Cluster adjacent Vision OCR lines vertically into clean review/comment blocks" },
        languages: { type: "array", items: { type: "string" }, description: "Vision OCR languages (default ['vi-VN','en-US'])" },
        delta: { type: "boolean", description: "<2ms Live AX Shadow Tree incremental delta read (macOS)" },
        since_gen: { type: "number", description: "Previous generation number for delta observe" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "cua_act",
    description: "RIVER CUA 4.5: Perform desktop & mobile actions on macOS (0 focus steal via Accessibility + SkyLight + Polite HID), Windows (native UIAutomation/Win32 or remote `win:<host>`), and Android (`android:<serial>`), protected by the Consequence Gate, unconditional password-field hard-block, and CAPTCHA kill-switch. Fastest modes: (1) `action:'do'` (System 1 `<1s` 0-token cache -> System 1.5 warm 9-provider fast planner); (2) `action:'steps'` (multi-step semantic pipeline in ONE call); (3) `stream`, `swarm`, `draw` (including full-color `image_path` painting), `vdisplay`, `win_targets`/`win_launch`/`win_control`, `android_devices`/`deep_link`.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Target app name / bundle ID / pid:<num>, OR 'win:<host>[:<app>]', OR 'android[:<serial>]'" },
        title: { type: "string", description: "Optional window title filter" },
        action: {
          type: "string",
          enum: ["do", "steps", "draw", "stream", "swarm", "batch_queue", "click", "type", "key", "menu", "scroll", "drag", "zoom", "file_dialog", "deep_link", "android_devices", "win_targets", "win_launch", "win_control", "vdisplay", "batch", "interleave", "auto_pace", "reflex_start", "reflex_stop", "rec_start", "rec_stop"],
        },
        window_id: { type: "number", description: "Optional explicit macOS window_id or Windows HWND for multi-window parallelism" },
        op: { type: "string", description: "Sub-operation: for vdisplay (start|move|restore|status|stop), file_dialog (choose|save|status), batch_queue (list|clear), win_control (focus|minimize|maximize|restore|close|move)" },
        width: { type: "number", description: "Width in logical points/pixels (vdisplay, win_control)" },
        height: { type: "number", description: "Height in logical points/pixels (vdisplay, win_control)" },
        w: { type: "number", description: "Probe width for action:'auto_pace'" },
        url: { type: "string", description: "For action:'deep_link': Android deep-link URI (https://, etc.)" },
        uri: { type: "string", description: "Alias for url on action:'deep_link'" },
        package_name: { type: "string", description: "Optional Android package name for action:'deep_link'" },
        resource_id: { type: "string", description: "Android UIAutomator resource-id selector for click/type" },
        target: { type: "string", description: "For action:'win_launch': Windows app/executable path or safe https:// URL" },
        automation_id: { type: "string", description: "Windows UIAutomation AutomationId selector" },
        full_screen: { type: "boolean", description: "For Windows screenshot capture: full virtual desktop" },
        subject: { type: "string", description: "For action:'draw': drawing subject (e.g. 'cat', 'house', 'architecture diagram')" },
        primitives: { type: "array", description: "For action:'draw': optional normalized [0..1] vector primitives" },
        canvas_box: { type: "array", items: { type: "number" }, description: "For action:'draw': optional [x,y,w,h] canvas rect" },
        select_tool: { type: "string", description: "For action:'draw': optional pen/draw button label" },
        use_llm: { description: "For action:'draw': 'auto' | true | false (false = 0-token procedural vector library)" },
        allow_hid_fallback: { type: "boolean", description: "For action:'draw': allow brief-activate HID fallback when app rejects background SkyLight (default true)" },
        verify: { type: "boolean", description: "For action:'draw'/'swarm': enable <0.5ms SCStream ROI ink verification (default true)" },
        image_path: { type: "string", description: "For action:'draw' (v4.4): absolute path to a photo/image (PNG/JPG/HEIC/WebP) to paint full-color via CIE-Lab K-Means++ Color-Layer Decomposer + Auto Color-Picker" },
        style: { type: "string", enum: ["oil", "watercolor", "illustration", "photoreal"], description: "For action:'draw' with image_path: artistic brushwork style (default 'oil')" },
        colors: { type: "number", description: "For action:'draw' with image_path: K-Means++ CIE-Lab palette size (default 32)" },
        max_strokes: { type: "number", description: "For action:'draw' with image_path: stroke budget cap (default 26000)" },
        color_picker: { type: "object", description: "For action:'draw' with image_path: optional explicit generic color-picker geometry ({type:'rgb_bars'|'swatches'|'hex_field', ...}); omitted -> automatic zero-hardcode AX/OCR/RGB discovery" },
        roi: { type: "array", items: { type: "number" }, description: "Normalized [rx, ry, rw, rh] OCR crop for action:'stream'" },
        group_blocks: { type: "boolean", description: "Cluster multi-line OCR blocks vertically in action:'stream'" },
        stop_on_text: { description: "String or array of strings that stop action:'stream' immediately when seen" },
        stop_on_regex: { type: "string", description: "Regex string that stops action:'stream' immediately when matched" },
        stop_on_captcha: { type: "boolean", description: "Hard-stop immediately on CAPTCHA/anti-bot gates in action:'stream' (default true)" },
        scroll_pixels: { type: "number", description: "Pixel scroll distance per step for action:'stream' / 'scroll'" },
        scroll_rx: { type: "number", description: "Normalized x anchor for smooth trackpad scroll (default 0.5)" },
        scroll_ry: { type: "number", description: "Normalized y anchor for smooth trackpad scroll (default 0.56)" },
        pixels: { type: "number", description: "Explicit pixel distance for action:'scroll'" },
        hold_lease: { type: "boolean", description: "Hold one Polite HID lease across action:'stream' burst (default true, with >38px Human-Yield)" },
        max_scrolls: { type: "number", description: "For action:'stream': scroll budget cap" },
        max_items: { type: "number", description: "For action:'stream': max unique items to extract" },
        pace_ms: { type: "number", description: "For action:'stream': delay between scrolls (ms)" },
        item_pattern: { type: "string", description: "For action:'stream': optional item title regex" },
        match: { description: "For action:'stream': keyword/array/filter object for CRUD actions" },
        crud: { type: "object", description: "For action:'stream': {mode:'extract'|'react'|'reply'|'steps', label, reply_text, approval_mode:'queue'|'auto_safe', max_actions}" },
        queue_action: { type: "string", enum: ["list", "clear"], description: "Alias for op on action:'batch_queue'" },
        concurrency: { type: "number", description: "For action:'swarm': max concurrent window workers (default 10)" },
        interleave_draws: { type: "boolean", description: "For action:'swarm': batch draw jobs into native SkyLight ui_interleave" },
        goal: { type: "string", description: "For action:'do': natural-language GUI goal executed via System 1 (<1s, 0 tokens) or System 1.5 warm multi-LLM planner" },
        mode: { type: "string", enum: ["auto", "system1", "system1.5", "cold", "target", "dodge"], description: "For action:'do': auto|system1|system1.5|cold; for action:'reflex_start': target|dodge" },
        provider: { type: "string", description: "Optional System 1.5 LLM provider override: auto, openai, anthropic, gemini, grok, muse, deepseek, openrouter, ollama, custom" },
        model: { type: "string", description: "Optional System 1.5 model override (e.g. gpt-5.4-mini, claude-haiku-4-5, gemini-2.5-flash, grok-4-fast, muse-spark-1.3, qwen2.5:7b)" },
        base_url: { type: "string", description: "Optional OpenAI-compatible base URL override" },
        max_turns: { type: "number", description: "Max System 1.5 turns (default 5)" },
        auto_learn: { type: "boolean", description: "Auto-compile successful System 1.5 runs into System 1 skill cache (default true)" },
        confirm: { type: "boolean", description: "Set true ONLY after explicit user confirmation for high-risk actions (external_comm, financial, destructive)" },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              action: { type: "string" }, click: {}, type: {}, menu: {}, key: {}, wait_for: {}, scroll_until: {},
              sleep: { type: "number" }, scroll: {}, drag: {}, observe: {}, if_exists: {},
              then: { type: "array", items: { type: "object" } },
              label: { type: "string" }, role: { type: "string" }, near: { type: "string" },
              labels: { type: "array", items: { type: "string" } }, element_index: { type: "number" },
              text: { type: "string" }, replace: { type: "boolean" }, press_enter: { type: "boolean" },
              path: { type: "string" }, keys: { type: "array", items: { type: "string" } }, timeout_ms: { type: "number" },
            },
          },
          description: "For action:'steps': ordered list of step objects. Supports click (label/role/near/labels), type (supports Unicode + background typing), menu, key, scroll_until, wait_for, observe, if_exists, sleep.",
        },
        observe_after: { type: "boolean" },
        stop_on_error: { type: "boolean" },
        delay_ms: { type: "number" },
        element_index: { type: "number" },
        label: { type: "string" },
        role: { type: "string" },
        near: { type: "string" },
        nth: { type: "number" },
        labels: { type: "array", items: { type: "string" } },
        sequence: { type: "array", items: { type: "number" } },
        x: { type: "number" }, y: { type: "number" },
        rx: { type: "number", description: "Normalized window-relative x in [0..1] (Retina/DPI-proof)" },
        ry: { type: "number", description: "Normalized window-relative y in [0..1] (Retina/DPI-proof)" },
        allow_polite_hid: { type: "boolean", description: "Allow Polite HID Lease (owner-idle wait + >38px Human-Yield + atomic cursor/focus snap-back) when an opaque window empirically rejects background input (default true)" },
        button: { type: "string", enum: ["left", "right"] },
        double: { type: "boolean" },
        hover: { type: "boolean", description: "Move pointer to target without clicking (opens hover menus/tooltips)" },
        modifiers: { type: "array", items: { type: "string" }, description: "Modifier keys held during click/drag: ['cmd'|'shift'|'alt'|'ctrl']" },
        hold_ms: { type: "number", description: "Long-press duration in ms for click or key hold" },
        duration_ms: { type: "number", description: "Drag or gesture duration in ms" },
        to_app: { type: "string", description: "For cross-window drag: destination app name" },
        to_title: { type: "string", description: "For cross-window drag: destination window title" },
        to_window_id: { type: "number", description: "For cross-window drag: destination window_id" },
        to_label: { type: "string", description: "For drag: semantic destination label" },
        rx1: { type: "number" }, ry1: { type: "number" }, rx2: { type: "number" }, ry2: { type: "number" },
        to_rx: { type: "number" }, to_ry: { type: "number" },
        text: { type: "string" },
        press_enter: { type: "boolean" },
        replace: { type: "boolean" },
        keys: { type: "array", items: { type: "string" } },
        times: { type: "number" },
        global: { type: "boolean" },
        path: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
          description: "Menu path (string 'File > New' or array ['File','New']), file path for file_dialog, or MP4 output path for rec_start",
        },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "number" },
        by: { type: "string", enum: ["line", "page"] },
        from_element: { type: "number" }, to_element: { type: "number" },
        from: { type: "array", items: { type: "number" } }, to: { type: "array", items: { type: "number" } },
        strokes: { type: "array" }, bin_b64: { type: "string" }, bin_path: { type: "string" },
        pace_us: { type: "number" }, stroke_gap_us: { type: "number" }, coalesce_safe: { type: "boolean" },
        jobs: { type: "array" }, chunk_strokes: { type: "number" },
        verify_after: { type: "boolean" }, verify_roi: { type: "array", items: { type: "number" } },
        roi_min_pixels: { type: "number" }, roi_threshold: { type: "number" },
        mode_reflex: { type: "string" }, target_rgb: { type: "array", items: { type: "number" } },
        rec_id: { type: "string" }, fps: { type: "number" }, scale: { type: "number" },
      },
      required: ["action"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "cua_verify",
    description: "RIVER CUA 4.5: Verify a post-condition via Accessibility/UIAutomation text/element check OR via <0.5ms Zero-Copy SCStream ROI diff / Metal GPU SSIM.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string" },
        title: { type: "string" },
        text: { type: "string", description: "Expected text in the window" },
        element: { type: "string", description: "Expected control label" },
        roi: { type: "array", items: { type: "number" }, description: "[x,y,w,h] for <0.5ms SCStream visual diff" },
        save_baseline: { type: "boolean" },
        threshold: { type: "number" },
        min_pixels: { type: "number" },
        ref_path: { type: "string", description: "Reference PNG/JPEG for Metal GPU SSIM" },
        off_x: { type: "number" }, off_y: { type: "number" }, tile_size: { type: "number" }, scale: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "cua_run_skill",
    description: "RIVER CUA 4.5: Execute a natural-language GUI workflow via System 1 auto-compiled skill cache (<1s, 0 tokens) -> System 1.5 warm multi-LLM fast planner (~2-4s, auto-learns into System 1).",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string" },
        title: { type: "string" },
        task: { type: "string", description: "Natural-language task goal" },
        goal: { type: "string", description: "Alias for task" },
        mode: { type: "string", enum: ["auto", "system1", "system1.5", "cold"] },
        provider: { type: "string", description: "Optional System 1.5 LLM provider override" },
        model: { type: "string", description: "Optional System 1.5 model override" },
        base_url: { type: "string", description: "Optional OpenAI-compatible base URL override" },
        max_turns: { type: "number" },
        auto_learn: { type: "boolean" },
        confirm: { type: "boolean" },
      },
      required: ["app"],
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "cua_learn",
    description: "Compile a verified multi-step workflow into System 1 parameterized skill cache (in standalone mode, immediately available for <1s 0-token replay even without any LLM API key; in central host mode, submitted as a proposal).",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string" },
        title: { type: "string" },
        template: { type: "string", description: "Example natural-language goal containing concrete values (auto-parameterized into {p1}, {p2}, ...)" },
        goal: { type: "string", description: "Alias for template" },
        steps: { type: "array", items: { type: "object" }, description: "Semantic step objects (avoid numeric element_index)" },
        evidence: { type: "string" },
      },
      required: ["app", "steps"],
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "cua_status",
    description: "Inspect RIVER CUA 4.5 health: native OS engines (macOS river-ax/river-core-v2/river-vdisplay or Windows river-win-core.exe), compiled System 1 skill count, and configured multi-LLM providers.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "cua_task",
    description: "Check status of running tasks or stop an active computer task.",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["status", "stop"] } },
      required: ["action"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

async function proxyCall(tool, args) {
  const base = hostUrl.replace(/\/+$/, "");
  if (tool === "cua_status") {
    const r = await fetch(`${base}/cua/tools`, { headers: hostHeaders() });
    return r.json();
  }
  const r = await fetch(`${base}/cua/call`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ tool, args }),
  });
  return r.json();
}

let cachedRuntime = null;
async function getRuntime() {
  if (!cachedRuntime) cachedRuntime = await createStandaloneRuntime();
  return cachedRuntime;
}

async function dispatchTool(tool, args) {
  if (hostUrl) return proxyCall(tool, args);
  const rt = await getRuntime();
  return rt.call(tool, args);
}

// ── CLI Commands ──────────────────────────────────────────────────────────────
async function cmdMcp() {
  if (!hostUrl) await getRuntime();
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", async (line) => {
    const s = line.trim();
    if (!s) return;
    let m;
    try { m = JSON.parse(s); } catch { return; }
    if (m.id === undefined) return; // JSON-RPC notification
    try {
      if (m.method === "initialize") {
        return send({
          jsonrpc: "2.0",
          id: m.id,
          result: {
            protocolVersion: m.params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "river-cua", version: VERSION },
          },
        });
      }
      if (m.method === "ping") return send({ jsonrpc: "2.0", id: m.id, result: {} });
      if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: TOOLS } });
      if (m.method === "tools/call") {
        const name = m.params?.name || "";
        const args = m.params?.arguments || {};
        const data = await dispatchTool(name, args);
        return send({
          jsonrpc: "2.0",
          id: m.id,
          result: { content: [{ type: "text", text: JSON.stringify(data) }], isError: !data?.ok },
        });
      }
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
    } catch (e) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: String(e?.message || e) } });
    }
  });
}

async function cmdCall(tool) {
  if (!tool) { console.error("Usage: echo '{\"app\":\"Calculator\"}' | river-cua call <tool>"); process.exit(2); }
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  let args = {};
  if (raw) {
    try { args = JSON.parse(raw); } catch { console.error("river-cua: stdin must be valid JSON"); process.exit(2); }
  }
  const res = await dispatchTool(tool, args);
  console.log(JSON.stringify(res));
  process.exit(res?.ok ? 0 : 1);
}

async function cmdProviders() {
  const list = listProviderStatus(process.env);
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ version: VERSION, providers: list }, null, 2));
    return;
  }
  console.log(`\nRIVER CUA ${VERSION} — Supported System 1.5 LLM Providers\n`);
  console.log("  Provider       Status        Default Model             Env Variable(s)");
  console.log("  ───────────────────────────────────────────────────────────────────────────────────────");
  for (const p of list) {
    const tag = p.active ? "★ ACTIVE  " : p.configured ? "✓ ready   " : "· unset   ";
    console.log(`  ${p.id.padEnd(14)} ${tag}    ${p.default_model.padEnd(25)} ${p.env_vars.join(" | ")}`);
  }
  const active = list.find((p) => p.active);
  console.log("");
  if (active) {
    console.log(`  Active System 1.5 provider: ${active.name} (${active.id}) — override with RIVER_CUA_PROVIDER / RIVER_CUA_MODEL.`);
  } else {
    console.log("  No System 1.5 API key set -> running in Zero-Key Host-LLM + System 1 Cache mode.");
    console.log("  Set any key above (e.g. ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, XAI_API_KEY, META_API_KEY, or OLLAMA_HOST) for 7x-27x System 1.5/1 speed.");
  }
  console.log("");
}

function findDotNetCsc() {
  const windir = process.env.WINDIR || "C:\\Windows";
  const cands = [
    join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  return cands.find((p) => existsSync(p)) || null;
}

async function cmdDoctor() {
  const checks = [];
  const add = (name, ok, detail, fix = "", optional = false) => checks.push({ name, ok, optional, detail, fix });

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("Node.js >= 20", nodeMajor >= 20, process.version, "Install Node.js 20+");

  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";
  const isLinux = process.platform === "linux";
  let platVer = `${process.platform} (${process.arch})`;
  if (isMac) {
    try { platVer = "macOS " + execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim() + ` (${process.arch})`; } catch {}
  } else if (isWin) {
    platVer = `Windows (${process.arch})`;
  } else if (isLinux) {
    platVer = `Linux (${process.arch}) — remote Windows (win:<host>) & Android ADB client mode`;
  }
  add("Platform", isMac || isWin || isLinux, platVer, "macOS & Windows native desktop engines supported; Linux runs as remote Windows/Android MCP client");

  if (isMac) {
    let swiftOk = false, swiftVer = "not found";
    try { swiftVer = execFileSync("swiftc", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")[0]; swiftOk = true; } catch {}
    add("Swift Toolchain", swiftOk, swiftVer, "Run: xcode-select --install");

    const axBin = process.env.RIVER_AX_BIN || join(PKG_ROOT, "native", "build", "river-ax");
    const v2Bin = process.env.RIVER_CORE_V2_BIN || join(PKG_ROOT, "native", "build", "river-core-v2");
    const vdBin = process.env.RIVER_VDISPLAY_BIN || join(PKG_ROOT, "native", "build", "river-vdisplay");
    add("river-ax binary", existsSync(axBin), existsSync(axBin) ? axBin : "missing", "Run: river-cua build");
    add("river-core-v2 binary", existsSync(v2Bin), existsSync(v2Bin) ? v2Bin : "missing", "Run: river-cua build");
    add("river-vdisplay bin", existsSync(vdBin), existsSync(vdBin) ? vdBin : "optional (not built)", "Run: river-cua build", true);

    if (existsSync(axBin)) {
      try {
        const out = execFileSync(axBin, [], {
          input: JSON.stringify({ id: 1, cmd: "front" }) + "\n",
          encoding: "utf8",
          timeout: 4000,
        }).trim().split("\n")[0];
        const j = JSON.parse(out);
        const permOk = !!j.ok && Boolean(j.name || j.pid);
        add("Accessibility (TCC)", permOk, permOk ? `OK (front: ${j.name || j.pid})` : (j.error || "permission denied"),
          "System Settings -> Privacy & Security -> Accessibility -> enable your terminal / MCP client");
      } catch (e) {
        add("Accessibility (TCC)", false, String(e.message || e).slice(0, 80),
          "System Settings -> Privacy & Security -> Accessibility -> enable your terminal / MCP client");
      }
    }

    if (existsSync(v2Bin)) {
      try {
        const rt = await getRuntime();
        const st = await rt.status();
        const v2 = st.native.river_core_v2;
        add("river-core-v2 live", !!v2?.ok, v2?.ok ? `${v2.gpu || "Metal"} · ping ${v2.ping_ms}ms · SkyLight=${v2.skylight}` : (v2?.error || "not ready"),
          "Grant Screen Recording permission in System Settings -> Privacy & Security -> Screen & System Audio Recording");
      } catch (e) {
        add("river-core-v2 live", false, String(e.message || e).slice(0, 80));
      }
    }
  } else if (isWin) {
    const csc = findDotNetCsc();
    add(".NET 4.x csc.exe", Boolean(csc), csc || "not found", "Built into Windows 10/11 under %WINDIR%\\Microsoft.NET\\Framework64\\v4.0.30319");

    const winBin = process.env.RIVER_WIN_CORE_BIN || join(PKG_ROOT, "native", "build", "river-win-core.exe");
    const winExists = existsSync(winBin);
    add("river-win-core.exe", winExists, winExists ? winBin : "missing", "Run: river-cua build");

    if (winExists) {
      try {
        const rt = await getRuntime();
        const st = await rt.status();
        const wc = st.native.river_win_core;
        add("river-win-core live", !!wc?.ok, wc?.ok ? `${wc.engine || "river-win-core"} · ping ${wc.ping_ms}ms` : (wc?.error || "ping failed"),
          "Run: river-cua build and verify .NET Framework 4.x runtime is available");
      } catch (e) {
        add("river-win-core live", false, String(e.message || e).slice(0, 80));
      }
    }
  }

  const provs = listProviderStatus(process.env);
  const active = provs.find((p) => p.active);
  add("System 1.5 LLM", true, active ? `${active.name} (${active.default_model})` : "Zero-Key Host-LLM + System 1 mode (optional: set ANTHROPIC_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY / XAI_API_KEY / META_API_KEY / OLLAMA_HOST)");

  const allRequiredOk = checks.every((c) => c.ok || c.optional);
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ version: VERSION, platform: process.platform, ok: allRequiredOk, checks }, null, 2));
    process.exit(allRequiredOk ? 0 : 1);
  }
  console.log(`\nRIVER CUA ${VERSION} Doctor\n`);
  for (const c of checks) {
    const icon = c.ok ? "✅" : c.optional ? "⚠️" : "❌";
    console.log(`  ${icon} ${c.name.padEnd(22)} ${c.detail}`);
    if (!c.ok && c.fix) console.log(`     ↳ Fix: ${c.fix}`);
  }
  console.log("");
  process.exit(allRequiredOk ? 0 : 1);
}

export function claudeDesktopConfigPath(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    return join(appData, "Claude", "claude_desktop_config.json");
  }
  if (platform === "linux") {
    const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
    return join(xdg, "Claude", "claude_desktop_config.json");
  }
  return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
}

function escapeTomlString(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function cmdSetup(client) {
  const binPath = resolve(PKG_ROOT, "bin", "river-cua.js");
  const nodePath = process.execPath;
  const write = argv.includes("--write");
  const hintEnvKeys = ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY", "META_API_KEY"];

  if (client === "claude-code") {
    console.log(`\nAdd RIVER CUA ${VERSION} to Claude Code (1 command):\n`);
    console.log(`  claude mcp add --transport stdio river-cua -- "${nodePath}" "${binPath}" mcp\n`);
    console.log("Optional — enable System 1.5 auto-planning with any provider (Claude / Gemini / OpenAI / Grok / Muse / Ollama):");
    console.log(`  claude mcp add --transport stdio -e ANTHROPIC_API_KEY=YOUR_KEY river-cua -- "${nodePath}" "${binPath}" mcp`);
    console.log(`  claude mcp add --transport stdio -e GEMINI_API_KEY=YOUR_KEY river-cua -- "${nodePath}" "${binPath}" mcp`);
    console.log(`  claude mcp add --transport stdio -e OPENAI_API_KEY=YOUR_KEY river-cua -- "${nodePath}" "${binPath}" mcp\n`);
    return;
  }

  if (client === "claude-desktop") {
    const cfgPath = claudeDesktopConfigPath();
    if (write) {
      mkdirSync(dirname(cfgPath), { recursive: true });
      let cfg = {};
      if (existsSync(cfgPath)) {
        copyFileSync(cfgPath, `${cfgPath}.bak-${Date.now()}`);
        try { cfg = JSON.parse(readFileSync(cfgPath, "utf8")); } catch {}
      }
      cfg.mcpServers = cfg.mcpServers || {};
      cfg.mcpServers["river-cua"] = { command: nodePath, args: [binPath, "mcp"] };
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
      const permNote = process.platform === "darwin" ? " and grant Accessibility + Screen Recording permissions" : "";
      console.log(`✅ Updated ${cfgPath} (backup saved). Restart Claude Desktop${permNote}.`);
      return;
    }
    console.log(`\nAdd to ${cfgPath} (or re-run with --write):\n`);
    console.log(JSON.stringify({ mcpServers: { "river-cua": { command: nodePath, args: [binPath, "mcp"], env: { NOTE_OPTIONAL: "Set ANY ONE of ANTHROPIC_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY / XAI_API_KEY / META_API_KEY / OLLAMA_HOST for System 1.5, or omit for Zero-Key mode" } } } }, null, 2));
    console.log("");
    return;
  }

  if (client === "codex") {
    console.log("\nAdd to ~/.codex/config.toml:\n");
    console.log(`[mcp_servers.river_cua]\ncommand = "${escapeTomlString(nodePath)}"\nargs = ["${escapeTomlString(binPath)}", "mcp"]\nstartup_timeout_sec = 30\n`);
    return;
  }

  if (client === "cursor") {
    console.log("\nAdd to ~/.cursor/mcp.json:\n");
    console.log(JSON.stringify({ mcpServers: { "river-cua": { command: nodePath, args: [binPath, "mcp"] } } }, null, 2));
    console.log("");
    return;
  }

  if (client === "windsurf") {
    console.log("\nAdd to ~/.codeium/windsurf/mcp_config.json:\n");
    console.log(JSON.stringify({ mcpServers: { "river-cua": { command: nodePath, args: [binPath, "mcp"] } } }, null, 2));
    console.log("");
    return;
  }

  if (client === "antigravity" || client === "gemini-cli") {
    const target = client === "antigravity" ? "Antigravity MCP settings" : "~/.gemini/settings.json";
    console.log(`\nAdd to ${target}:\n`);
    console.log(JSON.stringify({ mcpServers: { "river-cua": { command: nodePath, args: [binPath, "mcp"] } } }, null, 2));
    console.log("");
    return;
  }

  console.log("Usage: river-cua setup <claude-code | claude-desktop | codex | cursor | windsurf | antigravity | gemini-cli> [--write]");
  console.log("Supported optional System 1.5 env vars:", hintEnvKeys.join(", "), "OLLAMA_HOST, DEEPSEEK_API_KEY, OPENROUTER_API_KEY, RIVER_CUA_BASE_URL");
}

async function cmdSkills(sub, app) {
  const rt = await getRuntime();
  if (sub === "clear") {
    rt.clearSkills(app || null);
    console.log(JSON.stringify({ ok: true, cleared: app || "all" }));
    return;
  }
  const list = rt.listSkills(sub && sub !== "list" ? sub : app || null);
  console.log(JSON.stringify({ ok: true, count: list.length, skills: list }, null, 2));
}

function cmdBuild() {
  if (process.platform === "win32") {
    execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(PKG_ROOT, "native", "build-win.ps1")], { stdio: "inherit", timeout: 90_000 });
    return;
  }
  execFileSync("/bin/sh", [join(PKG_ROOT, "native", "build.sh")], { stdio: "inherit", timeout: 180_000 });
}

// ── Main Dispatch (symlink-safe guard so importing TOOLS / helpers in tests never executes CLI) ──
const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const selfReal = realpathSync(fileURLToPath(import.meta.url));
    const argvReal = realpathSync(resolve(process.argv[1]));
    return selfReal === argvReal;
  } catch { return false; }
})();

if (isMain) {
  const cmd = argv[0] || (process.stdin.isTTY ? "help" : "mcp");
  if (cmd === "mcp") await cmdMcp();
  else if (cmd === "call") await cmdCall(argv[1]);
  else if (cmd === "tools") console.log(JSON.stringify({ version: VERSION, mode: hostUrl ? "host-proxy" : "standalone", tools: TOOLS }, null, 2));
  else if (cmd === "status") console.log(JSON.stringify(await dispatchTool("cua_status", {}), null, 2));
  else if (cmd === "providers") await cmdProviders();
  else if (cmd === "doctor") await cmdDoctor();
  else if (cmd === "setup") cmdSetup(argv[1]);
  else if (cmd === "skills") await cmdSkills(argv[1], argv[2]);
  else if (cmd === "build") cmdBuild();
  else {
    console.log(`RIVER CUA ${VERSION} — Realtime Intelligence, Vision, Execution, Reasoning
Cross-Platform Computer Use MCP Server (macOS · Windows · Android ADB)

Commands:
  river-cua mcp                           Start MCP server over stdio (standalone, or --host <url> for remote proxy)
  river-cua doctor [--json]               Check platform engines, permissions, and LLM providers
  river-cua providers [--json]            List all 9 supported System 1.5 LLM providers & active selection
  river-cua setup <client> [--write]      Print/install MCP config (claude-code | claude-desktop | codex | cursor | windsurf | antigravity | gemini-cli)
  river-cua skills [list|clear [app]]     Manage System 1 auto-compiled skill cache
  river-cua build                         Compile native engine (macOS Swift + ObjC, or Windows .NET C#)
  river-cua call <tool>                   Invoke a CUA tool with JSON on stdin
`);
  }
}
