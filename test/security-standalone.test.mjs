#!/usr/bin/env node
// RIVER CUA 4.5 — Security, Concurrency Isolation, Runtime State, & Cross-OS CLI Regression Suite
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configure, runtimeFile } from "../lib/context.js";
import { compileSkill, upsertSkill } from "../lib/skill-cache.js";
import { parsePolicy, checkCall } from "../lib/policy.js";
import { setIdleSource, idleInfo } from "../lib/background.js";
import { createStandaloneRuntime } from "../server/standalone-runtime.js";
import { TOOLS, claudeDesktopConfigPath } from "../bin/river-cua.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    console.error(`  ❌ ${name}\n     ${e.stack || e.message}`);
    process.exitCode = 1;
  }
}

console.log("\nRIVER CUA 4.5 — Security, Isolation & Cross-OS Regression Tests\n");

// 1. P0 Concurrency Race-Condition Regression: confirm:true MUST NOT bleed across concurrent MCP calls
await test("AsyncLocalStorage isolates confirm:true across overlapping concurrent calls", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "river-cua-sec-"));
  try {
    const rt = await createStandaloneRuntime({ dataDir: tmp, allowHighRisk: false });

    let releaseSlowCall;
    const slowGate = new Promise((r) => { releaseSlowCall = r; });

    // Call A holds confirm:true open while awaiting; Call B runs concurrently WITHOUT confirm
    const pA = rt._runInConfirmContext(true, async () => {
      const before = await rt._evaluateEffectGate({ op: "click", label: "Delete", app: "Finder" });
      assert.equal(before, null, "confirmed call A should pass destructive gate");
      await slowGate;
      const after = await rt._evaluateEffectGate({ op: "click", label: "Delete", app: "Finder" });
      assert.equal(after, null, "confirmed call A should remain confirmed after yield");
      return "A_OK";
    });

    const pB = rt._runInConfirmContext(false, async () => {
      const blocked = await rt._evaluateEffectGate({ op: "click", label: "Delete", app: "Finder" });
      assert.equal(blocked?.ok, false, "unconfirmed concurrent call B MUST be blocked");
      assert.equal(blocked?.needs_owner, true, "unconfirmed call B MUST require owner confirmation");
      assert.equal(blocked?.tier_risk, "destructive");
      return "B_BLOCKED";
    });

    // Even confirmed calls MUST NEVER bypass password/secret fields
    const pSecret = rt._runInConfirmContext(true, async () => {
      const sec = await rt._evaluateEffectGate({ op: "type", role: "AXTextField", subrole: "AXSecureTextField", app: "Safari" });
      assert.equal(sec?.ok, false);
      assert.equal(sec?.blocked, true);
      assert.equal(sec?.tier_risk, "secret");
      return "SECRET_BLOCKED";
    });

    const bRes = await pB;
    const sRes = await pSecret;
    releaseSlowCall();
    const aRes = await pA;
    assert.deepEqual([aRes, bRes, sRes], ["A_OK", "B_BLOCKED", "SECRET_BLOCKED"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 2. P0 Runtime State Leak Regression: skill-cache MUST NEVER write inside package templates/
await test("runtimeFile & skill-cache never write into package templates/ when agentDir is null", () => {
  const tmpHome = mkdtempSync(join(tmpdir(), "river-cua-home-"));
  const prevHome = process.env.RIVER_CUA_HOME;
  try {
    process.env.RIVER_CUA_HOME = tmpHome;
    configure({ agentDir: null, templateDir: join(ROOT, "templates") });
    const target = runtimeFile("cua/skills-v2.json");
    assert.ok(target.startsWith(tmpHome), `expected runtimeFile under ${tmpHome}, got ${target}`);
    assert.ok(!target.includes(join(ROOT, "templates")), "runtimeFile must NEVER resolve inside templates/");

    const sk = compileSkill({
      app: "Calculator",
      goal: "Calculate 12 * 34 in Calculator",
      steps: [{ click: { labels: ["All Clear", "1", "2", "*", "3", "4", "="] } }],
    });
    assert.ok(sk);
    upsertSkill(sk);
    assert.equal(existsSync(join(ROOT, "templates", "cua")), false, "templates/cua must NEVER be created");
    assert.equal(existsSync(join(tmpHome, "cua", "skills-v2.json")), true, "skills-v2.json must be written under RIVER_CUA_HOME");
  } finally {
    if (prevHome === undefined) delete process.env.RIVER_CUA_HOME;
    else process.env.RIVER_CUA_HOME = prevHome;
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

// 3. E11 Regression: bin/river-cua.js invoked via symlink/junction AND path with spaces MUST execute (no silent exit 0)
await test("bin/river-cua.js executes cleanly via symlink/junction in path containing spaces", () => {
  const tmp = mkdtempSync(join(tmpdir(), "river cua link "));
  try {
    let targetPath;
    if (process.platform === "win32") {
      // Directory junctions work without elevated privileges on Windows
      const junctionDir = join(tmp, "repo link");
      symlinkSync(ROOT, junctionDir, "junction");
      targetPath = join(junctionDir, "bin", "river-cua.js");
    } else {
      const linkDir = join(tmp, "bin dir");
      mkdirSync(linkDir, { recursive: true });
      targetPath = join(linkDir, "river-cua-link.js");
      symlinkSync(join(ROOT, "bin", "river-cua.js"), targetPath);
    }
    const out = execFileSync(process.execPath, [targetPath, "tools"], { encoding: "utf8", timeout: 10_000 });
    const parsed = JSON.parse(out);
    assert.equal(parsed.version, "4.5.0");
    assert.equal(parsed.mode, "standalone");
    assert.ok(Array.isArray(parsed.tools) && parsed.tools.length >= 7);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 4. Cross-OS Claude Desktop config path resolution
await test("claudeDesktopConfigPath resolves macOS, Windows (%APPDATA%), and Linux XDG paths", () => {
  const mac = claudeDesktopConfigPath("darwin", {}, "/Users/demo");
  assert.ok(mac.includes("Library") && mac.endsWith("claude_desktop_config.json"));

  const win = claudeDesktopConfigPath("win32", { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" }, "C:\\Users\\demo");
  assert.ok(win.includes("Roaming") && win.includes("Claude") && win.endsWith("claude_desktop_config.json"));

  const lin = claudeDesktopConfigPath("linux", { XDG_CONFIG_HOME: "/home/demo/.config" }, "/home/demo");
  assert.ok(lin.includes(".config") && lin.endsWith("claude_desktop_config.json"));
});

// 5. MCP Schema completeness parity with runtime handlers
await test("MCP TOOLS schema covers all v4.5 actions, cross-OS params, and flexible path type", () => {
  const act = TOOLS.find((t) => t.name === "cua_act");
  const obs = TOOLS.find((t) => t.name === "cua_observe");
  assert.ok(act && obs);
  const props = act.inputSchema.properties;
  for (const requiredProp of [
    "op", "width", "height", "url", "uri", "package_name", "resource_id",
    "roi", "group_blocks", "stop_on_text", "stop_on_regex", "scroll_pixels",
    "hold_lease", "image_path", "style", "colors", "color_picker",
    "target", "automation_id", "full_screen", "queue_action", "duration_ms",
  ]) {
    assert.ok(props[requiredProp], `cua_act schema missing property: ${requiredProp}`);
  }
  assert.ok(Array.isArray(props.path.oneOf) && props.path.oneOf.some((x) => x.type === "string"), "path must accept string");
  assert.ok(obs.inputSchema.properties.full_screen, "cua_observe missing full_screen");
  assert.ok(obs.inputSchema.properties.include_panels, "cua_observe missing include_panels");
});

// 6. Policy ask_up_to & background hardware idleInfo sync regression
await test("policy.js ask_up_to and background.js setIdleSource/idleInfo work cleanly", async () => {
  const pol = parsePolicy(`---
window_lock_ms: 10000
agents:
  qa:
    name: QA
    key_env: CUA_KEY_QA
    tools: [cua_observe, cua_act]
    max_risk: read_only
    ask_up_to: reversible_write
    per_minute: 30
---`);
  assert.equal(pol.agents.qa.askUpTo, "reversible_write");
  assert.equal(checkCall(pol.agents.qa, "cua_act", { app: "Notes" }), null);

  setIdleSource(async () => ({ s: 42.5, source: "hardware" }));
  try {
    const info = await idleInfo();
    assert.deepEqual(info, { s: 42.5, source: "hardware" });
  } finally {
    setIdleSource(null);
  }
});

if (!process.exitCode) {
  console.log(`\nALL ${passed} SECURITY & REGRESSION TESTS PASSED!\n`);
}
