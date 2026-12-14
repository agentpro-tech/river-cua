// RIVER CUA 4.2 — Zero-Hardcode Opaque-Surface Capability Cache, Polite HID Lease & Blast-Radius Guards
// Never hardcodes app names. Empirically detects opaque surfaces (<= 2 AX nodes) and
// background-input rejection (via <0.5ms SCStream ROI pixel diff), then coordinates
// Polite HID Leases with 5 layered Blast-Radius Guards:
//   1. Human-Idle Wait Gate (never steals mouse/focus while owner is active; waits politely or defers)
//   2. Live Human-Yield Kill-Switch (>38px human cursor movement aborts immediately) + Global 6s Cooldown
//   3. Per-Bundle Polite HID Lease Rate Governor (stops runaway HID loops; pure background stays unlimited)
//   4. Click-Through Occlusion & OS Security Dialog Guard (checked natively in river-ax before HID down)
//   5. Atomic Snap-Back (restores previous frontmost app, cursor coordinates, and clipboard) + Sensitive Path / OCR Floor Guards
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { resolve as resolvePath } from "node:path";
import { idleInfo } from "./background.js";
import { lastHidSentAt } from "./ax.js";
import { routeData } from "./route.js";

const execFile = promisify(execFileCb);
const UTF8_ENV = { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROFILE_TTL_MS = 10 * 60_000;
const INTERRUPT_COOLDOWN_MS = 6_000;
const LEASE_WINDOW_MS = 60_000;
const MAX_LEASES_PER_MIN = 20;

const opaqueSurfaces = new Map(); // bundleId -> { at, wid, frame, ocrCount }
const bgInputProfiles = new Map(); // bundleId -> { status: "bg_works"|"bg_rejected", at, hits }
const leaseHistory = new Map();   // bundleId -> [timestamps]
let lastUserInterruptAt = 0;

export function markOpaqueSurface(bundleId, meta = {}) {
  if (!bundleId) return;
  opaqueSurfaces.set(bundleId, { at: Date.now(), ...meta });
}

export function isOpaqueSurface(bundleId) {
  if (!bundleId) return false;
  const e = opaqueSurfaces.get(bundleId);
  if (!e) return false;
  if (Date.now() - e.at > PROFILE_TTL_MS) { opaqueSurfaces.delete(bundleId); return false; }
  return true;
}

export function getBgInputProfile(bundleId) {
  if (!bundleId) return null;
  const e = bgInputProfiles.get(bundleId);
  if (!e) return null;
  if (Date.now() - e.at > PROFILE_TTL_MS) { bgInputProfiles.delete(bundleId); return null; }
  return e.status;
}

// Empirical-only update: NEVER cache bg_rejected unless background=0px AND polite_hid>0px!
export function recordBgInputResult(bundleId, { bgChanged = false, hidChanged = false } = {}) {
  if (!bundleId) return null;
  if (bgChanged) {
    bgInputProfiles.set(bundleId, { status: "bg_works", at: Date.now() });
    return "bg_works";
  }
  if (!bgChanged && hidChanged) {
    const prev = bgInputProfiles.get(bundleId);
    bgInputProfiles.set(bundleId, { status: "bg_rejected", at: Date.now(), hits: (prev?.hits || 0) + 1 });
    return "bg_rejected";
  }
  return getBgInputProfile(bundleId);
}

// Blast-Radius Guard #2: Global cooldown after human grabs the mouse (>38px kill-switch)
export function recordUserInterruption(nowMs = Date.now()) {
  lastUserInterruptAt = Number(nowMs) || Date.now();
}

export function userCooldownRemainingMs(nowMs = Date.now(), cooldownMs = INTERRUPT_COOLDOWN_MS) {
  if (!lastUserInterruptAt) return 0;
  return Math.max(0, cooldownMs - (nowMs - lastUserInterruptAt));
}

// Blast-Radius Guard #3: Per-bundle Polite HID Lease Rate Governor (stops runaway HID flickering!)
export function checkLeaseBudget(bundleId, { nowMs = Date.now(), maxPerMin = MAX_LEASES_PER_MIN } = {}) {
  const key = bundleId || "_default";
  const arr = (leaseHistory.get(key) || []).filter((ts) => nowMs - ts < LEASE_WINDOW_MS);
  leaseHistory.set(key, arr);
  if (arr.length >= maxPerMin) {
    const oldest = arr[0];
    return {
      ok: false,
      rate_limited: true,
      retry_after_ms: Math.max(1_000, LEASE_WINDOW_MS - (nowMs - oldest)),
      error: `Polite HID lease budget exceeded (${arr.length}/${maxPerMin} per min for ${key}) — pausing to prevent focus/cursor thrashing`,
    };
  }
  return { ok: true, used: arr.length, limit: maxPerMin };
}

export function recordLeaseUse(bundleId, nowMs = Date.now()) {
  const key = bundleId || "_default";
  const arr = (leaseHistory.get(key) || []).filter((ts) => nowMs - ts < LEASE_WINDOW_MS);
  arr.push(nowMs);
  leaseHistory.set(key, arr);
}

// Blast-Radius Guard #4: Sensitive credential/key path blocker for OS Open/Save file dialogs
const SENSITIVE_PATH_PATTERNS = [
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.gnupg(\/|$)/i,
  /(^|\/)\.kube(\/|$)/i,
  /(^|\/)\.config\/river-cua(\/|$)/i,
  /(^|\/)Library\/Keychains(\/|$)/i,
  /(^|\/)\.env(\.[^/]+)?$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa|credentials\.json|service[-_]?account.*\.json)$/i,
  /\.(pem|key|p12|pfx|kdbx|keychain|keychain-db)$/i,
  /^\/etc\/(shadow|passwd|sudoers)$/i,
];

export function isSensitiveFilePath(rawPath) {
  const p = String(rawPath || "").trim();
  if (!p) return { sensitive: false, reason: null };
  const normalized = p.startsWith("~") ? p : resolvePath(p);
  for (const re of SENSITIVE_PATH_PATTERNS) {
    if (re.test(p) || re.test(normalized)) {
      return { sensitive: true, reason: `sensitive credential/key path matched (${re.source})` };
    }
  }
  return { sensitive: false, reason: null };
}

// Blast-Radius Guard #5: OCR Confidence Floor & Unlabeled Icon Ambiguity Guard
export function checkVisualTargetSafety(el, { minConf = 0.40, explicitIndex = false } = {}) {
  if (!el) return { ok: true };
  if (el.role === "AXVisualIcon" && !explicitIndex) {
    return {
      ok: false,
      ambiguous_visual_target: true,
      error: "unlabeled AXVisualIcon cannot be fuzzy-clicked by text; pass explicit element_index or normalized rx/ry",
    };
  }
  if (el.role === "AXOCRText" && typeof el.conf === "number" && el.conf < minConf) {
    return {
      ok: false,
      low_ocr_confidence: true,
      conf: el.conf,
      error: `OCR text "${String(el.label || "").slice(0, 40)}" has low confidence (${el.conf} < ${minConf}) — refused blind click to limit blast radius`,
    };
  }
  return { ok: true };
}

export function clearSurfaceProfiles() {
  opaqueSurfaces.clear();
  bgInputProfiles.clear();
  leaseHistory.clear();
  lastUserInterruptAt = 0;
}

// Pure decision helper (unit-tested across all edge cases)
export function shouldDeferHid({
  idleS,
  sinceRiverS = Infinity,
  cursorDriftPx = 0,
  minIdleS = 1.5,
  maxDriftPx = 4,
  strict = "owner_active",
  locked = false,
  bench = false,
  cooldownMs = 0,
} = {}) {
  if (bench) return { ok: false, defer: false, why: "background-only run (CUA-bench)" };
  if (strict === "always") return { ok: false, defer: false, why: "strict background mode is on" };
  if (cooldownMs > 0) {
    return { ok: false, defer: true, cooldown: true, why: `owner recently reclaimed mouse (global cooldown ${(cooldownMs / 1000).toFixed(1)}s left)` };
  }
  if (locked || strict === "never") return { ok: true };
  if (Number.isFinite(cursorDriftPx) && cursorDriftPx > maxDriftPx) {
    return { ok: false, defer: true, why: `owner cursor is moving (${cursorDriftPx.toFixed(0)}px drift)` };
  }
  const riverWasLast = Number.isFinite(sinceRiverS) && idleS !== null && idleS !== undefined && Math.abs(sinceRiverS - idleS) < 0.85;
  if (idleS !== null && idleS !== undefined && idleS < minIdleS && !riverWasLast) {
    return { ok: false, defer: true, why: `owner is actively using the Mac (last input ${idleS.toFixed(1)}s ago)` };
  }
  return { ok: true };
}

export async function waitForOwnerIdle({
  minIdleS = 1.5,
  waitMs = 2_500,
  pollMs = 120,
  driftSampleMs = 45,
  getIdle = idleInfo,
  getCursor = null,
  getLastRiverHid = lastHidSentAt,
  getConfig = () => routeData().background,
  isLocked = () => false,
  isBench = () => false,
  getCooldownMs = () => userCooldownRemainingMs(),
} = {}) {
  const cfg = getConfig() || { strict: "owner_active", owner_active_s: 20 };
  const effectiveMinIdle = Math.max(0.8, Math.min(Number(minIdleS) || 1.5, Number(cfg.owner_active_s) || 20));
  const deadline = Date.now() + Math.max(0, Math.min(Number(waitMs) || 0, 15_000));

  for (;;) {
    const cd = getCooldownMs ? Number(getCooldownMs()) || 0 : 0;
    if (cd > 0 && Date.now() + cd > deadline) {
      return {
        ok: false,
        background_only: true,
        owner_active: true,
        owner_cooldown: true,
        polite_hid_deferred: true,
        retry_after_ms: cd,
        error: `owner recently reclaimed mouse — Polite HID globally paused for ${(cd / 1000).toFixed(1)}s`,
      };
    }

    const rawIdle = await getIdle().catch(() => null);
    const idleS = (rawIdle && typeof rawIdle === "object") ? rawIdle.s : rawIdle;
    const isHardwareIdle = Boolean(rawIdle && typeof rawIdle === "object" && rawIdle.source === "hardware");
    const last = (isHardwareIdle || !getLastRiverHid) ? 0 : getLastRiverHid();
    const sinceRiverS = last ? (Date.now() - last) / 1000 : Infinity;

    let driftPx = 0;
    if (getCursor && cfg.strict === "owner_active" && !isLocked() && !isBench()) {
      const c0 = await getCursor().catch(() => null);
      if (c0 && c0.x !== undefined && c0.y !== undefined) {
        await sleep(driftSampleMs);
        const c1 = await getCursor().catch(() => null);
        if (c1 && c1.x !== undefined && c1.y !== undefined) {
          driftPx = Math.hypot(c1.x - c0.x, c1.y - c0.y);
        }
      }
    }

    const decision = shouldDeferHid({
      idleS,
      sinceRiverS,
      cursorDriftPx: driftPx,
      minIdleS: effectiveMinIdle,
      strict: cfg.strict,
      locked: !!isLocked(),
      bench: !!isBench(),
      cooldownMs: cd,
    });
    if (decision.ok) return { ok: true, idle_s: idleS };
    if (!decision.defer || Date.now() >= deadline) {
      return {
        ok: false,
        background_only: true,
        owner_active: !!decision.defer,
        owner_cooldown: !!decision.cooldown,
        polite_hid_deferred: !!decision.defer,
        retry_after_ms: decision.cooldown ? Math.max(1_000, cd) : (decision.defer ? 2_000 : undefined),
        error: `${decision.why} — deferred Polite HID lease without stealing cursor or focus`,
      };
    }
    await sleep(Math.min(pollMs, Math.max(20, deadline - Date.now())));
  }
}

export async function withSavedClipboard(fn) {
  let prev = null;
  let hadPrev = false;
  try {
    const { stdout } = await execFile("/usr/bin/pbpaste", [], { timeout: 1_500, env: UTF8_ENV, maxBuffer: 4 * 1024 * 1024 });
    prev = stdout;
    hadPrev = true;
  } catch {}
  try {
    return await fn();
  } finally {
    if (hadPrev && prev !== null) {
      await new Promise((resolve) => {
        const p = execFileCb("/usr/bin/pbcopy", [], { timeout: 1_500, env: UTF8_ENV }, () => resolve());
        try { p.stdin?.end(prev, "utf8"); } catch { resolve(); }
      });
    }
  }
}

export async function acquirePoliteHidLease({
  target,
  minIdleS = 1.5,
  waitMs = 2_500,
  settleMs = 75,
  humanYieldPx = 38,
  getFrontAndCursor,
  activatePid,
  setFronting = () => {},
  isLocked = () => false,
  isBench = () => false,
} = {}) {
  const budget = checkLeaseBudget(target?.bundleId || target?.name);
  if (!budget.ok) return { ...budget, background_only: true, polite_hid_deferred: true };

  const idleGate = await waitForOwnerIdle({
    minIdleS,
    waitMs,
    getCursor: getFrontAndCursor,
    isLocked,
    isBench,
  });
  if (!idleGate.ok) return idleGate;

  recordLeaseUse(target?.bundleId || target?.name);
  const prev = await getFrontAndCursor();
  const prevPid = prev?.front_pid || null;
  const needActivate = !!(target?.pid && prevPid !== target.pid);
  const prevCursor = (prev?.x !== undefined && prev?.y !== undefined) ? { x: prev.x, y: prev.y } : null;

  setFronting(+1);
  if (needActivate) {
    await activatePid(target.pid, target.windowId);
    if (settleMs > 0) await sleep(settleMs);
  }
  // Re-check right before touching HID: if owner grabbed the mouse during settleMs, yield immediately & arm global cooldown!
  if (prevCursor) {
    const now = await getFrontAndCursor().catch(() => null);
    if (now && now.x !== undefined && Math.hypot(now.x - prevCursor.x, now.y - prevCursor.y) > humanYieldPx) {
      if (needActivate && prevPid) await activatePid(prevPid, 0).catch(() => {});
      setFronting(-1);
      recordUserInterruption();
      return { ok: false, user_interrupted: true, error: "owner moved mouse before HID lease started — yielded immediately (6s global cooldown)" };
    }
  }
  return {
    ok: true,
    lease: {
      targetPid: target?.pid || 0,
      prevPid,
      needActivate,
      prevCursor,
      lastPosted: prevCursor,
      humanYieldPx,
      interrupted: false,
      released: false,
      activatePid,
      getFrontAndCursor,
      setFronting,
    },
  };
}

export async function checkPoliteLeaseAlive(lease) {
  if (!lease || lease.released) return { ok: false, error: "lease closed" };
  if (lease.interrupted) return { ok: false, user_interrupted: true, error: "owner reclaimed mouse — lease yielded" };
  const ref = lease.lastPosted || lease.prevCursor;
  if (ref && lease.getFrontAndCursor) {
    const cur = await lease.getFrontAndCursor().catch(() => null);
    if (cur && cur.x !== undefined && Math.hypot(cur.x - ref.x, cur.y - ref.y) > (lease.humanYieldPx || 38)) {
      lease.interrupted = true;
      recordUserInterruption();
      return { ok: false, user_interrupted: true, error: "owner moved mouse >38px mid-batch — yielded immediately (6s global cooldown)" };
    }
  }
  return { ok: true };
}

export async function releasePoliteHidLease(lease, { restoreCursorFn = null } = {}) {
  if (!lease || lease.released) return;
  lease.released = true;
  try {
    if (!lease.interrupted && lease.prevCursor && restoreCursorFn) {
      const ref = lease.lastPosted || lease.prevCursor;
      const cur = lease.getFrontAndCursor ? await lease.getFrontAndCursor().catch(() => null) : null;
      const moved = cur && cur.x !== undefined && ref ? Math.hypot(cur.x - ref.x, cur.y - ref.y) > (lease.humanYieldPx || 38) : false;
      if (!moved) {
        await restoreCursorFn(lease.prevCursor).catch(() => {});
      } else {
        lease.interrupted = true;
        recordUserInterruption();
      }
    }
    if (lease.needActivate && lease.prevPid) {
      await sleep(15);
      await lease.activatePid(lease.prevPid, 0).catch(() => {});
    }
  } finally {
    lease.setFronting(-1);
  }
}

export async function withPoliteHidLease({
  target,
  minIdleS = 1.5,
  waitMs = 2_500,
  settleMs = 75,
  humanYieldPx = 38,
  getFrontAndCursor,
  activatePid,
  setFronting = () => {},
  isLocked = () => false,
  isBench = () => false,
  fn,
} = {}) {
  const acq = await acquirePoliteHidLease({
    target, minIdleS, waitMs, settleMs, humanYieldPx, getFrontAndCursor, activatePid, setFronting, isLocked, isBench,
  });
  if (!acq.ok) return acq;
  const { lease } = acq;
  try {
    const res = await fn({ prevCursor: lease.prevCursor, prevPid: lease.prevPid, lease });
    if (res?.user_interrupted) {
      lease.interrupted = true;
      recordUserInterruption();
    }
    return res;
  } finally {
    await releasePoliteHidLease(lease);
  }
}
