// macOS app resolution & launch helpers (alias lookup + phonetic fallback + lsappinfo).
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { macData } from "./mac.js";
import { parseLsappinfo, firstAsn } from "./lsappinfo.js";
import { matchApp } from "./app-match.js";

const execFile = promisify(execFileCb);
const APP_DIRS = [
  "/Applications", "/Applications/Utilities",
  "/System/Applications", "/System/Applications/Utilities",
  join(homedir(), "Applications"),
];
const FRONT_TIMEOUT_MS = 3_000;


const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d")
  .toLowerCase().replace(/\.app$/, "").replace(/\s+/g, " ").trim();

let index = null, indexAt = 0;
function appIndex() {
  if (index && Date.now() - indexAt < 5 * 60_000) return index;
  const seen = new Map();
  for (const dir of APP_DIRS) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".app")) continue;
      const key = norm(n);
      if (!seen.has(key)) seen.set(key, { name: n.replace(/\.app$/, ""), path: join(dir, n), key });
    }
  }
  if (!seen.has("finder")) seen.set("finder", { name: "Finder", path: "/System/Library/CoreServices/Finder.app", key: "finder" });
  index = [...seen.values()]; indexAt = Date.now();
  return index;
}

export function resolveApp(query) {
  const q = norm(query);
  if (!q) return null;
  const alias = macData().aliases[q];
  const target = alias ? norm(alias) : q;
  const apps = appIndex();
  return apps.find((a) => a.key === target)
    || apps.filter((a) => a.key.startsWith(target)).sort((a, b) => a.key.length - b.key.length)[0]
    || apps.filter((a) => a.key.includes(target)).sort((a, b) => a.key.length - b.key.length)[0]
    || matchApp(query, apps)?.app
    || null;
}

export async function bundleIdOf(path) {
  try { return (await execFile("defaults", ["read", join(path, "Contents", "Info"), "CFBundleIdentifier"], { timeout: 3_000 })).stdout.trim(); }
  catch { return null; }
}

export async function frontApp() {
  try {
    const asn = firstAsn((await execFile("lsappinfo", ["front"], { timeout: 2_000 })).stdout);
    if (!asn) return { bundle_id: null, name: null, pid: null };
    const info = (await execFile("lsappinfo", ["info", "-only", "bundleID", "-only", "name", "-only", "pid", asn], { timeout: 2_000 })).stdout;
    return parseLsappinfo(info);
  } catch { return { bundle_id: null, name: null, pid: null }; }
}

// macOS 14+ cooperative activation: background processes cannot always raise newly launched apps via `open`.
// NSRunningApplication.activateWithOptions brings the launched bundle to front without TCC prompts.
async function activateBundle(bundleId) {
  const js = `ObjC.import("AppKit"); var a = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(${JSON.stringify(bundleId)}).firstObject; a ? a.activateWithOptions(3) : false;`;
  try { await execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", js], { timeout: 3_000 }); return true; } catch { return false; }
}

export async function openApp(args = {}) {
  const t0 = Date.now();
  const query = String(args.name || "").trim();
  const isBundleId = /^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/i.test(query);
  let app = null, bundleId = null;
  if (isBundleId) {
    bundleId = query;
  } else {
    app = resolveApp(query);
    if (!app) return { ok: false, tier: 1, error: `no app matching "${query}" in ${APP_DIRS.join(", ")}` };
    bundleId = await bundleIdOf(app.path);
  }
  try {
    await execFile("open", isBundleId ? ["-b", bundleId] : ["-a", app.path], { timeout: 5_000 });
  } catch (err) {
    return { ok: false, tier: 1, app: app?.name || query, error: `open failed: ${String(err.stderr || err.message).trim().slice(0, 200)}` };
  }
  let front = await frontApp(), nudged = false;
  while (bundleId && front.bundle_id !== bundleId && Date.now() - t0 < FRONT_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 60));
    if (!nudged && Date.now() - t0 > 700) nudged = await activateBundle(bundleId);
    front = await frontApp();
  }
  const ms = Date.now() - t0;
  const inFront = !!bundleId && front.bundle_id === bundleId;
  const out = { ok: inFront, tier: 1, method: (isBundleId ? "open -b" : "open -a") + (nudged ? " + activate" : ""), app: app?.name || front.name || query, bundle_id: bundleId, ms_to_front: ms };
  if (!inFront) out.error = `${out.app} launched but ${front.name || "another app"} was still in front after ${FRONT_TIMEOUT_MS / 1000}s`;
  return out;
}
