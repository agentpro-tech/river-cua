// Strict background-mode policy for macOS focus protection.
// Policy is data-driven via ROUTE.md (`background` block):
//   strict: always       never activate target windows or send real hardware HID events
//           owner_active defer activation while the user interacted within owner_active_s seconds
//           never        allow brief activation with snap-back
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { routeData } from "./route.js";
import { lastHidSentAt } from "./ax.js";
import { frontApp } from "./apps.js";

const execFile = promisify(execFileCb);
let sourceOf = () => "";
export function setFocusSource(fn) { sourceOf = typeof fn === "function" ? fn : () => ""; }

let inputLocked = () => false;
export function setInputLocked(fn) { inputLocked = typeof fn === "function" ? fn : () => false; }

// Optional hardware-only idle source hook (falls back to macOS IOHIDSystem HIDIdleTime).
let idleSource = null;
export function setIdleSource(fn) { idleSource = typeof fn === "function" ? fn : null; }

export async function systemIdleSeconds() {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execFile("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"], { timeout: 1500 });
    const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
    return m ? Number(m[1]) / 1e9 : null;
  } catch { return null; }
}

// Returns { s: seconds since last user input (or null), source: "hardware" | "system" }
export async function idleInfo() {
  if (idleSource) {
    try {
      const r = await idleSource();
      if (typeof r === "number" && Number.isFinite(r)) return { s: r, source: "system" };
      if (r && Number.isFinite(r.s)) return { s: r.s, source: r.source === "hardware" ? "hardware" : "system" };
    } catch {}
  }
  return { s: await systemIdleSeconds(), source: "system" };
}

export async function idleSeconds() { return (await idleInfo()).s; }

export function decideFront(cfg, { idleS, sinceRiverS, bench = false, locked = false }) {
  if (bench) return { ok: false, why: "background-only run (CUA-bench)" };
  if (cfg.strict === "always") return { ok: false, why: "strict background mode is on" };
  if (cfg.strict === "never" || locked || idleS === null || idleS === undefined) return { ok: true };
  const riverWasLast = Number.isFinite(sinceRiverS) && Math.abs(sinceRiverS - idleS) < 0.8;
  if (idleS < cfg.owner_active_s && !riverWasLast) return { ok: false, why: `⟨owner⟩ is actively using the machine (last input ${idleS.toFixed(1)} s ago)` };
  return { ok: true };
}

export async function mayTakeFront({ bundle = "" } = {}) {
  const cfg = routeData().background;
  const bench = /^cua-bench/.test(String(sourceOf() || ""));
  if (bundle && !bench && cfg.strict !== "always") { try { if ((await frontApp())?.bundle_id === bundle) return { ok: true }; } catch {} }
  if (bench || cfg.strict !== "owner_active") return decideFront(cfg, { bench });
  let locked = false; try { locked = !!inputLocked(); } catch {}
  if (locked) return decideFront(cfg, { locked });
  const { s: idleS, source } = await idleInfo();
  const last = source === "hardware" ? 0 : lastHidSentAt();
  return decideFront(cfg, { idleS, sinceRiverS: last ? (Date.now() - last) / 1000 : Infinity });
}

export const backgroundOnlyError = (why) =>
  `${why}: this step needs the app in front for a moment (a Cmd shortcut, the real pointer or the scroll wheel), which would take ⟨owner⟩'s focus. ` +
  `Do it another way in the background (an Accessibility element, a menu, or background step), or ask ⟨owner⟩ before taking the screen.`;
