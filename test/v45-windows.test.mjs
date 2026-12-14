#!/usr/bin/env node
// RIVER CUA 4.5 — Standalone Windows Backend Verification Suite
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const {
  isWindowsTarget, parseWindowsTarget, resolveWindowsEndpoint, matchWinElement,
  _setWindowsRpc, windowsObserve, windowsClick, windowsType, windowsKey,
  windowsMenu, windowsDrag, windowsLaunch, windowsSteps, windowsStream,
} = await import(pathToFileURL(join(ROOT, "lib/windows-cua.js")).href);

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS  ${name}`); }
  catch (e) { failed++; console.error(`  FAIL  ${name}\n        ${e?.stack || e}`); }
}

console.log("=== RIVER CUA 4.5 Standalone Windows Backend Suite ===");

await test("Zero-Hardcode Audit: lib/windows-cua.js & native/river-win-core.cs contain zero app/host hardcodes", () => {
  const forbidden = /\b(HTKK|MISA|iTaxViewer)\b|\b192\.168\.\d+\.\d+\b|C:\\\\Users\\\\(?!demo|user|example|runner|Public)/i;
  for (const rel of ["lib/windows-cua.js", "native/river-win-core.cs"]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    const m = forbidden.exec(src);
    assert.equal(m, null, `Found forbidden hardcoded token "${m?.[0]}" in ${rel}`);
  }
});

await test("Target parser handles macOS remote win:<host>:<app>, URL targets, native win32, and ignores Android", () => {
  assert.equal(isWindowsTarget("android:emulator-5554", "win32"), false);
  assert.equal(isWindowsTarget("Notepad", "darwin"), false);
  assert.equal(isWindowsTarget("Notepad", "win32"), true);
  assert.equal(isWindowsTarget("win:my-vm", "darwin"), true);
  assert.deepEqual(parseWindowsTarget("win:my-vm:Notepad", "darwin"), { mode: "remote", host: "my-vm", app: "Notepad" });
  assert.deepEqual(parseWindowsTarget("windows:10.0.0.5:5960:Calc", "darwin"), { mode: "remote", host: "10.0.0.5", port: 5960, app: "Calc" });
  assert.deepEqual(parseWindowsTarget("Calculator", "win32"), { mode: "local", host: "local", app: "Calculator" });
  const ep = resolveWindowsEndpoint(parseWindowsTarget("win:10.0.0.9:Notepad", "darwin"), {});
  assert.equal(ep.ok, true);
  assert.equal(ep.url, "http://10.0.0.9:5960");
});

await test("Semantic Windows UIA matcher ranks automation_id, exact label, role & near anchor", () => {
  const els = [
    { i: 1, role: "AXStaticText", control_type: "Text", label: "Notes", cx: 100, cy: 260 },
    { i: 2, role: "AXTextField", control_type: "Edit", label: "Input", automation_id: "txtNotes", cx: 220, cy: 262 },
    { i: 3, role: "AXButton", control_type: "Button", label: "Save", automation_id: "btnSave", cx: 300, cy: 320 },
  ];
  assert.equal(matchWinElement(els, { automation_id: "btnSave" }).i, 3);
  assert.equal(matchWinElement(els, { role: "textfield", near: "Notes" }).i, 2);
});

await test("Full mocked Windows workflow: observe -> click -> Vietnamese type -> password block -> gate -> launch -> steps -> stream + CAPTCHA", async () => {
  let screen = 0;
  _setWindowsRpc(async (_ep, cmd, args) => {
    if (cmd === "tree") {
      const texts = screen === 0 ? ["Doc A"] : (screen === 1 ? ["Done 2024"] : ["Please verify you are human (CAPTCHA)"]);
      return {
        ok: true, window_id: 9991, pid: 4200, app: "Notepad", title: "Untitled - Notepad",
        frame: { x: 100, y: 100, w: 800, h: 600 },
        elements: [
          { i: 1, role: "AXTextField", control_type: "Edit", label: "Editor", cx: 400, cy: 300, rx: 0.5, ry: 0.5, enabled: true },
          { i: 2, role: "AXTextField", control_type: "Edit", label: "Password", password: true, cx: 400, cy: 360, rx: 0.5, ry: 0.6, enabled: true },
          { i: 3, role: "AXButton", control_type: "Button", label: "Send", cx: 500, cy: 420, rx: 0.62, ry: 0.7, enabled: true },
          { i: 4, role: "AXButton", control_type: "Button", label: "OK", cx: 420, cy: 420, rx: 0.52, ry: 0.7, enabled: true },
        ],
        texts,
      };
    }
    if (cmd === "scroll") { screen++; return { ok: true }; }
    if (cmd === "click") return { ok: true, via: "uia_invoke", window_id: 9991 };
    if (cmd === "type") return { ok: true, via: "win32_sendinput_unicode", window_id: 9991, typed_chars: args.text.length };
    return { ok: true };
  });

  try {
    const app = "win:10.0.0.10:Notepad";
    const gate = async (q) => (/send|delete/i.test(q.label || "") ? { ok: false, needs_owner: true, error: "gate_blocked" } : null);
    assert.equal((await windowsObserve({ app })).ok, true);
    assert.equal((await windowsClick({ app, label: "Send" }, { gate })).needs_owner, true);
    assert.equal((await windowsClick({ app, label: "OK" }, { gate })).ok, true);
    assert.equal((await windowsType({ app, element_index: 2, text: "secret" }, { gate })).secret_field, true);
    assert.equal((await windowsType({ app, label: "Editor", text: "Tiếng Việt 100%", replace: true }, { gate })).ok, true);
    assert.equal((await windowsMenu({ app, path: ["File", "Save"] }, { gate })).ok, true);
    assert.equal((await windowsKey({ app, keys: ["ctrl", "s"] }, { gate })).ok, true);
    assert.equal((await windowsDrag({ app, rx1: 0.2, ry1: 0.3, rx2: 0.7, ry2: 0.3 })).ok, true);
    assert.equal((await windowsLaunch({ app: "win:10.0.0.10", target: "ms-msdt:/id PCWDiagnostic" })).blocked, true);
    assert.equal((await windowsLaunch({ app: "win:10.0.0.10", target: "notepad.exe" })).ok, true);
    assert.equal((await windowsSteps({ app, observe_after: false, steps: [{ click: "OK" }, { key: ["ctrl", "a"] }] }, { gate })).completed, 2);
    screen = 0;
    assert.equal((await windowsStream({ app, max_scrolls: 5, pace_ms: 120, stop_on_regex: "2024" })).stop_reason, "stop_condition_matched");
    screen = 2;
    assert.equal((await windowsStream({ app, max_scrolls: 5, pace_ms: 120 })).captcha_detected, true);
  } finally {
    _setWindowsRpc(null);
  }
});

console.log(`\n=== SUMMARY: ${passed}/${passed + failed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
