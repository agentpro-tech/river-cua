// macOS screen lock detection via ioreg (CGSSessionScreenIsLocked, no TCC required).
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { apiRoutes } from "./context.js";
const execFile = promisify(execFileCb);

let cache = { at: 0, locked: null };
export async function screenLocked({ fresh = false } = {}) {
  if (process.platform !== "darwin") return false;
  if (!fresh && Date.now() - cache.at < 2_000) return cache.locked;
  let locked = null;
  try {
    const { stdout } = await execFile("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-a"], { timeout: 3_000, maxBuffer: 4 * 1024 * 1024 });
    locked = /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(stdout);
  } catch {}
  cache = { at: Date.now(), locked };
  return locked;
}

// Guidance hints returned to agents when GUI access is blocked by screen lock or Space isolation.
export const API_ROUTES = apiRoutes();
export const LOCKED_HINT = `Mac screen is locked: macOS hides every app's interface, so ui_* tools cannot read, click or type until ⟨owner⟩ unlocks. Do it through API tools instead: ${API_ROUTES}. If no API tool fits, tell ⟨owner⟩ it needs the Mac unlocked.`;
export const OFF_SPACE_HINT = `The app's window is on another desktop (Space), full screen, minimized or hidden, so keys, scrolling and screenshots cannot reach it. Still possible in the background: ui_inspect, ui_click with element_index (sequence for several buttons), ui_type with element_index (replace:true sets the whole field). Otherwise use an API tool (${API_ROUTES}), or window_control (unhide, restore, here) to bring the window back first. Do not open_app just to work around this.`;
