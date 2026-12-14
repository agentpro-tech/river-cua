#!/usr/bin/env node
// RIVER CUA 4.2 — Full 4-Axis Matrix & Blast-Radius Gate Test Suite (standalone repo)
import assert from "node:assert/strict";
import {
  markOpaqueSurface, isOpaqueSurface, getBgInputProfile, recordBgInputResult, clearSurfaceProfiles,
  shouldDeferHid, waitForOwnerIdle, withPoliteHidLease,
  recordUserInterruption, userCooldownRemainingMs, checkLeaseBudget, recordLeaseUse,
  isSensitiveFilePath, checkVisualTargetSafety,
} from "../lib/polite-hid.js";
import { extractStructuredItems } from "../lib/stream-engine.js";
import { uiFileDialog } from "../lib/ui-driver.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

await test("Guard #1: shouldDeferHid blocks active owner, cursor drift, and strict modes", () => {
  assert.equal(shouldDeferHid({ idleS: 0.4, sinceRiverS: 10, cursorDriftPx: 0, minIdleS: 1.5, strict: "owner_active" }).defer, true);
  assert.equal(shouldDeferHid({ idleS: 3.0, sinceRiverS: 10, cursorDriftPx: 14, minIdleS: 1.5, strict: "owner_active" }).defer, true);
  assert.equal(shouldDeferHid({ idleS: 0.25, sinceRiverS: 0.3, cursorDriftPx: 0, minIdleS: 1.5, strict: "owner_active" }).ok, true);
  assert.equal(shouldDeferHid({ idleS: 2.5, sinceRiverS: 20, cursorDriftPx: 1, minIdleS: 1.5, strict: "owner_active" }).ok, true);
  assert.equal(shouldDeferHid({ idleS: 60, strict: "always" }).defer, false);
});

await test("Guard #2: Global 6s post-interruption cooldown pauses Polite HID after >38px yield", async () => {
  clearSurfaceProfiles();
  recordUserInterruption(Date.now());
  assert.ok(userCooldownRemainingMs() > 4_000);
  const r = await waitForOwnerIdle({
    minIdleS: 1.0, waitMs: 180, pollMs: 30, driftSampleMs: 5,
    getIdle: async () => 10.0, getCursor: async () => ({ x: 500, y: 500 }),
    getLastRiverHid: () => 0, getConfig: () => ({ strict: "owner_active", owner_active_s: 20 }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.owner_cooldown, true);
  clearSurfaceProfiles();
});

await test("Guard #2b: withPoliteHidLease restores front PID & arms cooldown on >38px grab", async () => {
  clearSurfaceProfiles();
  let reads = 0, ran = false, fronting = 0;
  const calls = [];
  const r = await withPoliteHidLease({
    target: { pid: 999, windowId: 77, bundleId: "com.test.app" }, minIdleS: 1.0, waitMs: 100, settleMs: 5,
    getFrontAndCursor: async () => (++reads === 1 ? { front_pid: 111, x: 300, y: 400 } : { front_pid: 999, x: 390, y: 400 }),
    activatePid: async (pid, wid) => calls.push({ pid, wid }),
    setFronting: (d) => { fronting += d; },
    isLocked: () => true,
    fn: async () => { ran = true; return { ok: true }; },
  });
  assert.equal(r.user_interrupted, true);
  assert.equal(ran, false);
  assert.equal(fronting, 0);
  assert.equal(calls[calls.length - 1].pid, 111);
  assert.ok(userCooldownRemainingMs() > 4_000);
  clearSurfaceProfiles();
});

await test("Guard #3: Per-bundle Polite HID Lease Rate Governor caps runaway loops", () => {
  clearSurfaceProfiles();
  const now = Date.now();
  for (let i = 0; i < 20; i++) recordLeaseUse("com.test.loop", now);
  assert.equal(checkLeaseBudget("com.test.loop", { nowMs: now, maxPerMin: 20 }).rate_limited, true);
  assert.equal(checkLeaseBudget("com.test.other", { nowMs: now, maxPerMin: 20 }).ok, true);
  clearSurfaceProfiles();
});

await test("Guard #4: Sensitive file paths hard-blocked in uiFileDialog", async () => {
  assert.equal(isSensitiveFilePath("~/.ssh/id_ed25519").sensitive, true);
  assert.equal(isSensitiveFilePath("/Users/demo/.env").sensitive, true);
  assert.equal(isSensitiveFilePath("/Users/demo/Documents/report.pdf").sensitive, false);
  const res = await uiFileDialog({ app: "Finder", path: "~/.ssh/id_ed25519" });
  assert.equal(res.blocked, true);
  assert.equal(res.sensitive_path, true);
});

await test("Guard #5: OCR confidence floor & unlabeled AXVisualIcon ambiguity guard", () => {
  assert.equal(checkVisualTargetSafety({ role: "AXOCRText", label: "Pay", conf: 0.28 }).low_ocr_confidence, true);
  assert.equal(checkVisualTargetSafety({ role: "AXOCRText", label: "Đánh giá", conf: 0.92 }).ok, true);
  assert.equal(checkVisualTargetSafety({ role: "AXVisualIcon", label: "icon_top_right_1" }, { explicitIndex: false }).ambiguous_visual_target, true);
  assert.equal(checkVisualTargetSafety({ role: "AXVisualIcon", label: "icon_top_right_1" }, { explicitIndex: true }).ok, true);
});

await test("Anti-poisoning cache & OCR stream extraction", () => {
  clearSurfaceProfiles();
  markOpaqueSurface("com.example.opaque", { wid: 1 });
  assert.equal(isOpaqueSurface("com.example.opaque"), true);
  recordBgInputResult("com.example.opaque", { bgChanged: false, hidChanged: false });
  assert.equal(getBgInputProfile("com.example.opaque"), null);
  recordBgInputResult("com.example.opaque", { bgChanged: false, hidChanged: true });
  assert.equal(getBgInputProfile("com.example.opaque"), "bg_rejected");
  const items = extractStructuredItems([{ i: 0, role: "AXOCRText", label: "Đánh giá", value: "Đánh giá", rx: 0.25, ry: 0.35 }]);
  assert.equal(items.length, 1);
  clearSurfaceProfiles();
});

console.log(`STANDALONE_MATRIX_BLAST_RADIUS_TESTS_PASS (${passed}/${passed})`);
