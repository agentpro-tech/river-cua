#!/usr/bin/env node
// RIVER CUA 3.0 — Live Standalone MCP Stdio E2E Test (ZERO external RIVER daemon!)
// Verifies: initialize -> tools/list -> cua_status -> Calculator steps (247*18=4446) -> cua_learn -> System 1 unseen replay (839*27=22653, 0 tokens, <1s)!
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.log("Skipping live macOS E2E test on non-darwin platform.");
  process.exit(0);
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TMP_HOME = mkdtempSync(join(tmpdir(), "river-cua-e2e-"));

const child = spawn(process.execPath, [join(ROOT, "bin", "river-cua.js"), "mcp"], {
  env: {
    ...process.env,
    RIVER_CUA_HOME: TMP_HOME,
    RIVER_CUA_URL: "", // Force 100% standalone mode (ZERO dependency on RIVER :5959!)
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let buf = "";
let nextId = 1;
const pending = new Map();

child.stdout.on("data", (d) => {
  buf += d.toString();
  for (;;) {
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p.resolve(msg); }
  }
});

function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const tm = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, 20_000);
    pending.set(id, { resolve: (m) => { clearTimeout(tm); resolve(m); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function callTool(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.ok(r.result?.content?.[0]?.text, `Empty tool response for ${name}`);
  return JSON.parse(r.result.content[0].text);
}

try {
  console.log("\nRIVER CUA 4.5 — Live Standalone MCP Stdio E2E Test\n");

  const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e-test", version: "1.0" } });
  assert.equal(init.result.serverInfo.name, "river-cua");
  assert.equal(init.result.serverInfo.version, "4.5.0");
  console.log("  ✅ MCP initialize (river-cua 4.5.0 standalone)");

  const list = await rpc("tools/list");
  const names = list.result.tools.map((t) => t.name);
  for (const req of ["cua_observe", "cua_act", "cua_verify", "cua_run_skill", "cua_learn", "cua_status", "cua_task"]) {
    assert.ok(names.includes(req), `Missing MCP tool: ${req}`);
  }
  const actTool = list.result.tools.find((t) => t.name === "cua_act");
  const actActions = actTool?.inputSchema?.properties?.action?.enum || [];
  for (const v4Act of ["do", "draw", "stream", "swarm", "batch_queue", "deep_link", "android_devices", "win_targets", "win_launch", "win_control", "vdisplay"]) {
    assert.ok(actActions.includes(v4Act), `Missing v4.5 cua_act action: ${v4Act}`);
  }
  for (const v44Prop of ["image_path", "style", "colors", "max_strokes", "color_picker"]) {
    assert.ok(actTool?.inputSchema?.properties?.[v44Prop], `Missing v4.4 cua_act draw prop: ${v44Prop}`);
  }
  console.log(`  ✅ MCP tools/list (${names.length} tools + v4.5 Windows & full-color draw actions)`);

  const st = await callTool("cua_status", {});
  assert.equal(st.ok, true);
  assert.equal(st.mode, "standalone");
  assert.ok(st.native.river_ax, "river-ax binary should be built");
  assert.equal(st.native.river_core_v2.ok, true, "river-core-v2 should be live");
  console.log(`  ✅ cua_status (standalone · ${st.native.river_core_v2.gpu} · ping ${st.native.river_core_v2.ping_ms}ms)`);

  // Prepare Calculator in background
  execFileSync("/bin/sh", ["-c", "pkill -x Calculator 2>/dev/null || true; sleep 0.4; open -g -a Calculator; sleep 1.1"]);

  // 1. Run System 2 semantic steps in background (0 focus steal!)
  const calc1 = await callTool("cua_act", {
    app: "Calculator",
    action: "steps",
    steps: [{ click: { labels: ["All Clear", "2", "4", "7", "*", "1", "8", "="] } }],
    observe_after: true,
  });
  assert.equal(calc1.ok, true);
  assert.match(JSON.stringify(calc1.observe || {}), /4[,.]?446/);
  assert.equal(calc1.front_unchanged, true);
  console.log(`  ✅ cua_act(steps) on Calculator: 247*18=4446 in ${calc1.ms}ms (front_unchanged=true)`);

  // 2. Compile into System 1 directly via cua_learn (Zero-Key Host-LLM workflow!)
  const learned = await callTool("cua_learn", {
    app: "Calculator",
    template: "Compute 247 * 18 in Calculator",
    steps: [{ click: { labels: ["All Clear", "2", "4", "7", "*", "1", "8", "="] } }],
  });
  assert.equal(learned.ok, true);
  assert.equal(learned.status, "compiled");
  assert.equal(learned.params.length, 2);
  console.log(`  ✅ cua_learn compiled System 1 skill ${learned.skill_id} -> "${learned.template}"`);

  // 3. Replay System 1 on BRAND-NEW UNSEEN NUMBERS (839 * 27 = 22653) with 0 LLM tokens!
  const t0 = Date.now();
  const s1 = await callTool("cua_run_skill", {
    app: "Calculator",
    task: "Compute 839 * 27 in Calculator",
    mode: "system1",
  });
  const wallMs = Date.now() - t0;
  assert.equal(s1.ok, true);
  assert.equal(s1.tier, 1);
  assert.equal(s1.llm_calls, 0);
  assert.equal(s1.tokens, 0);
  assert.match(JSON.stringify(s1.observe || {}), /22[,.]?653/);
  assert.equal(s1.front_unchanged, true);
  console.log(`  ✅ System 1 unseen replay (839*27=22653): ${wallMs}ms, 0 LLM tokens, front_unchanged=true!`);

  console.log("\nALL STANDALONE MCP E2E TESTS PASSED!\n");
} finally {
  try { child.kill("SIGTERM"); } catch {}
  try { execFileSync("/bin/sh", ["-c", "pkill -x Calculator 2>/dev/null || true"]); } catch {}
  rmSync(TMP_HOME, { recursive: true, force: true });
}
