// RIVER CUA 4.5 — Universal Windows UIAutomation & Win32 Backend
// Supports BOTH:
//   1. Native Windows host (`process.platform === "win32"`): spawns persistent `river-win-core.exe` over stdio (<5ms)
//   2. Cross-host / VM control from macOS/Linux (`app: "win:<host>"` or `"windows:<host>:<app>"`):
//      connects over authenticated LAN/loopback HTTP (`river-win-core.exe --serve` in Session 1) with <15ms latency
//      and 0% disturbance to the Mac mouse, keyboard, or focus!
//
// Zero external npm dependencies · 100% Zero-Hardcode · Full Consequence Gate + IsPassword hard-block +
// Vietnamese Unicode typing + PrintWindow background capture + Vision OCR fallback!
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { v2FileOcr, coreV2Ready } from "./core-v2.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
const fold = (s) => norm(s).toLowerCase();

export const WIN_CAPTCHA_RE = /(?<![\p{L}\p{N}_])(captcha|recaptcha|hcaptcha|cloudflare\s+turnstile|verify\s+you\s+are\s+human|are\s+you\s+a\s+robot|unusual\s+traffic|too\s+many\s+requests|access\s+temporarily\s+blocked|xác\s+minh\s+bạn\s+là\s+người|bảo\s+vệ\s+chống\s+bot|tạm\s+khóa\s+tài\s+khoản)(?![\p{L}\p{N}_])/iu;
const BLOCKED_WIN_SCHEMES = /^(file|javascript|vbscript|ms-msdt|search-ms|shell|cmd|powershell):/i;

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = 5960;

// Injectable RPC hook for deterministic unit & mutation tests
let customRpc = null;
export function _setWindowsRpc(fn) { customRpc = fn || null; }

// Last snapshot cache per endpoint+hwnd for fast semantic matching & element_index resolution
const lastSnapshots = new Map(); // key -> { hwnd, app, title, frame, elements, texts, at }

// ── Target Parsing (100% Zero-Hardcode) ────────────────────────────────────────
export function isWindowsTarget(app, platform = process.platform) {
  const s = String(app || "").trim();
  if (/^(android|adb)(:.*)?$/i.test(s)) return false;
  if (/^(win|windows)(:.*)?$/i.test(s)) return true;
  if (platform === "win32") return true;
  return false;
}

export function parseWindowsTarget(app, platform = process.platform) {
  const s = String(app || "").trim();
  if (/^(android|adb)(:.*)?$/i.test(s)) return null;

  const m = /^(?:win|windows)(?::(.*))?$/i.exec(s);
  if (m) {
    const rest = (m[1] || "").trim();
    if (!rest) return { mode: platform === "win32" ? "local" : "remote", host: platform === "win32" ? "local" : null, app: "" };
    // Explicit URL: win:http://10.0.0.5:5960 or win:http://10.0.0.5:5960:Notepad
    const urlMatch = /^(https?:\/\/[^/\s]+?)(?::([^0-9/][^]*))?$/i.exec(rest);
    if (urlMatch) {
      return { mode: "remote", url: urlMatch[1], host: urlMatch[1], app: (urlMatch[2] || "").trim() };
    }
    // host[:port][:app] or alias[:app]
    const parts = rest.split(":");
    const host = parts[0].trim();
    if (parts.length === 1) return { mode: host.toLowerCase() === "local" ? "local" : "remote", host, app: "" };
    if (/^\d{2,5}$/.test(parts[1])) {
      return {
        mode: "remote",
        host,
        port: Number(parts[1]),
        app: parts.slice(2).join(":").trim(),
      };
    }
    return {
      mode: host.toLowerCase() === "local" ? "local" : "remote",
      host,
      app: parts.slice(1).join(":").trim(),
    };
  }

  if (platform === "win32") {
    return { mode: "local", host: "local", app: s };
  }
  return null;
}

// ── Generic Host Config Registry (~/.config/river-cua/windows-hosts.json + ~/.ssh/config) ──
function loadHostsConfig() {
  const candidates = [
    process.env.RIVER_CUA_WIN_HOSTS_FILE,
    join(homedir(), ".config", "river-cua", "windows-hosts.json"),
    join(homedir(), ".river-cua", "windows-hosts.json"),
  ].filter(Boolean);
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, "utf8"));
      if (j && typeof j === "object") return { file: f, ...j };
    } catch {}
  }
  return { file: null, default: null, hosts: {} };
}

function lookupSshHost(alias) {
  const sshCfg = join(homedir(), ".ssh", "config");
  if (!alias || !existsSync(sshCfg)) return null;
  try {
    const lines = readFileSync(sshCfg, "utf8").split(/\r?\n/);
    let matched = false;
    const out = {};
    for (const raw of lines) {
      const line = raw.replace(/#.*$/, "").trim();
      if (!line) continue;
      const m = /^Host\s+(.+)$/i.exec(line);
      if (m) {
        const names = m[1].trim().split(/\s+/);
        matched = names.some((n) => n.toLowerCase() === alias.toLowerCase());
        continue;
      }
      if (!matched) continue;
      const kv = /^(\S+)\s+(.+)$/.exec(line);
      if (!kv) continue;
      const k = kv[1].toLowerCase(), v = kv[2].trim();
      if (k === "hostname") out.hostname = v;
      else if (k === "user") out.user = v;
    }
    return out.hostname ? out : null;
  } catch {
    return null;
  }
}

function readTokenFile(filePath) {
  if (!filePath || !existsSync(filePath)) return "";
  try { return readFileSync(filePath, "utf8").trim(); } catch { return ""; }
}

export function resolveWindowsEndpoint(parsed, env = process.env) {
  if (!parsed) return { ok: false, error: "not a Windows target" };
  if (parsed.mode === "local") {
    return { ok: true, mode: "local", alias: "local", app: parsed.app || "" };
  }

  const cfg = loadHostsConfig();
  const hosts = cfg.hosts && typeof cfg.hosts === "object" ? cfg.hosts : {};
  const alias = parsed.host || env.RIVER_CUA_WIN_HOST || cfg.default || Object.keys(hosts)[0] || "";

  if (!alias && !parsed.url && !env.RIVER_CUA_WIN_URL) {
    return {
      ok: false,
      error: "no Windows host configured. Pass app:'win:<host>' (e.g. 'win:my-vm:Notepad'), set RIVER_CUA_WIN_URL, or add ~/.config/river-cua/windows-hosts.json.",
    };
  }

  const entry = hosts[alias] || hosts[String(alias).toLowerCase()] || null;
  const port = Number(parsed.port || entry?.port || env.RIVER_CUA_WIN_PORT || DEFAULT_PORT);

  let url = parsed.url || entry?.url || "";
  if (!url && env.RIVER_CUA_WIN_URL && (!parsed.host || parsed.host === env.RIVER_CUA_WIN_HOST)) {
    url = env.RIVER_CUA_WIN_URL;
  }
  if (!url && alias) {
    if (/^https?:\/\//i.test(alias)) {
      url = alias;
    } else if (/^\d+\.\d+\.\d+\.\d+$/.test(alias) || alias.includes(".")) {
      url = `http://${alias}:${port}`;
    } else {
      const ssh = lookupSshHost(alias);
      if (ssh?.hostname) url = `http://${ssh.hostname}:${port}`;
      else url = `http://${alias}:${port}`;
    }
  }
  url = url.replace(/\/+$/, "");

  const token = String(
    entry?.token
    || readTokenFile(entry?.token_file)
    || readTokenFile(join(homedir(), ".config", "river-cua", `win-${alias}.token`))
    || readTokenFile(join(homedir(), ".river-cua", `win-${alias}.token`))
    || env.RIVER_CUA_WIN_TOKEN
    || ""
  ).trim();

  const sshMatch = (!entry?.ssh_host && alias && !/^https?:\/\//i.test(alias)) ? lookupSshHost(alias) : null;
  const sshHost = entry?.ssh_host || (sshMatch ? alias : null);

  return {
    ok: true,
    mode: "remote",
    alias: alias || url,
    url,
    port,
    ssh_host: sshHost,
    token,
    app: parsed.app || "",
  };
}

// ── Automatic Encrypted SSH Loopback Tunnel Fallback (for macOS launchd Local-Network isolation & remote VMs) ──
const sshTunnels = new Map(); // alias -> { url, proc, readyPromise }

function pickFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function ensureSshTunnel(endpoint) {
  if (!endpoint?.ssh_host) return null;
  const key = `${endpoint.ssh_host}:${endpoint.port || DEFAULT_PORT}`;
  const existing = sshTunnels.get(key);
  if (existing && existing.proc && !existing.proc.killed && existing.proc.exitCode === null) {
    return existing.readyPromise;
  }
  const remotePort = Number(endpoint.port) || DEFAULT_PORT;
  const localPort = await pickFreeLoopbackPort().catch(() => 0);
  if (!localPort) return null;

  const url = `http://127.0.0.1:${localPort}`;
  const sshBin = process.platform === "win32" ? "ssh" : (existsSync("/usr/bin/ssh") ? "/usr/bin/ssh" : "ssh");
  const proc = spawn(sshBin, [
    "-N",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=6",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    endpoint.ssh_host,
  ], { stdio: ["ignore", "ignore", "ignore"] });
  if (typeof proc.unref === "function") proc.unref();

  const readyPromise = (async () => {
    const deadline = Date.now() + 5_500;
    while (Date.now() < deadline) {
      if (proc.killed || proc.exitCode !== null) return null;
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 700);
        const r = await fetch(`${url}/health`, { signal: ac.signal });
        clearTimeout(t);
        if (r.ok) return url;
      } catch {}
      await sleep(180);
    }
    try { proc.kill("SIGTERM"); } catch {}
    return null;
  })();

  proc.on("exit", () => {
    const cur = sshTunnels.get(key);
    if (cur && cur.proc === proc) sshTunnels.delete(key);
  });
  sshTunnels.set(key, { url, proc, readyPromise });
  return readyPromise;
}

// ── Persistent Local Stdio Daemon (when running natively on Windows win32) ─────
let localProc = null;
let localBuf = "";
let localReady = null;
let localNextId = 1;
const localPending = new Map();
let localReadyWaiters = [];

export function findWinCoreBin(env = process.env) {
  const candidates = [
    env.RIVER_WIN_CORE_BIN,
    join(PKG_ROOT, "native", "build", "river-win-core.exe"),
    join(PKG_ROOT, "..", "..", "native", "build", "river-win-core.exe"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[1] || "river-win-core.exe";
}

function ensureLocalDaemon() {
  if (localProc && !localProc.killed && localProc.exitCode === null) return localProc;
  const bin = findWinCoreBin();
  if (!existsSync(bin)) return null;
  localReady = null;
  const child = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  localProc = child;
  localBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    localBuf += chunk;
    for (;;) {
      const nl = localBuf.indexOf("\n");
      if (nl < 0) break;
      const line = localBuf.slice(0, nl).trim();
      localBuf = localBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.ev === "ready") {
        localReady = msg;
        const w = localReadyWaiters;
        localReadyWaiters = [];
        for (const fn of w) fn(msg);
        continue;
      }
      if (msg.id !== undefined && localPending.has(msg.id)) {
        const p = localPending.get(msg.id);
        localPending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
    }
  });
  child.on("exit", () => {
    if (localProc === child) localProc = null;
    localReady = null;
    for (const [, p] of localPending) { clearTimeout(p.timer); p.resolve({ ok: false, error: "river-win-core exited" }); }
    localPending.clear();
  });
  return child;
}

async function localWinCall(cmd, args = {}, timeoutMs = 15_000) {
  if (!localReady) {
    if (!ensureLocalDaemon()) {
      return { ok: false, error: `river-win-core.exe not built (${findWinCoreBin()}). Run: powershell -File native/build-win.ps1` };
    }
    await new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 4_000);
      if (typeof t.unref === "function") t.unref();
      localReadyWaiters.push((v) => { clearTimeout(t); resolve(v); });
    });
  }
  if (!localProc || localProc.killed || localProc.exitCode !== null) {
    return { ok: false, error: "river-win-core failed to start" };
  }
  const id = localNextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      localPending.delete(id);
      resolve({ ok: false, error: `river-win-core timeout (${cmd}, ${timeoutMs}ms)` });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    localPending.set(id, { resolve, timer });
    try {
      localProc.stdin.write(JSON.stringify({ id, cmd, ...args }) + "\n");
    } catch (e) {
      localPending.delete(id);
      clearTimeout(timer);
      resolve({ ok: false, error: `river-win-core write failed: ${e.message}` });
    }
  });
}

export function stopLocalWindowsDaemon() {
  const p = localProc;
  localProc = null;
  localReady = null;
  if (p && !p.killed && p.exitCode === null) {
    try { p.stdin?.end(); } catch {}
    try { p.kill("SIGTERM"); } catch {}
  }
}

export async function windowsLocalStatus(env = process.env) {
  const bin = findWinCoreBin(env);
  const built = existsSync(bin);
  if (process.platform !== "win32") {
    return { ok: false, built, binary: built ? bin : null, note: "native Windows engine runs on win32 hosts (or remotely via app:'win:<host>')" };
  }
  if (!built) {
    return { ok: false, built: false, binary: null, error: "river-win-core.exe not built (run: river-cua build)" };
  }
  const t0 = Date.now();
  const res = await localWinCall("ping", {}, 4_000).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  return {
    ok: !!res?.ok,
    built: true,
    binary: bin,
    ping_ms: Date.now() - t0,
    ...(res?.ok ? { engine: res.engine || "river-win-core", version: res.version || null } : { error: res?.error || "ping failed" }),
  };
}

// ── Unified RPC Transport (Local Stdio OR Authenticated Remote HTTP + Auto SSH Loopback Fallback) ──
async function httpRpcOnce(baseUrl, token, cmd, args, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const headers = { "Content-Type": "application/json; charset=utf-8" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cmd, ...args }),
      signal: ac.signal,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: false, error: `invalid JSON from ${baseUrl} (HTTP ${res.status})` }; }
    if (res.status === 401) {
      return { ok: false, unauthorized: true, error: `Windows CUA daemon at ${baseUrl} rejected Bearer token (HTTP 401).` };
    }
    return data;
  } catch (e) {
    const cause = e?.cause?.code || e?.cause?.message || "";
    const msg = e?.name === "AbortError" ? `timeout (${timeoutMs}ms)` : `${String(e?.message || e)}${cause ? ` (${cause})` : ""}`;
    return { ok: false, unreachable: true, error: `Windows CUA daemon unreachable at ${baseUrl}: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function winRpc(endpoint, cmd, args = {}, timeoutMs = 20_000) {
  if (customRpc) return customRpc(endpoint, cmd, args, { timeoutMs });
  if (!endpoint?.ok) return { ok: false, error: endpoint?.error || "invalid Windows endpoint" };

  if (endpoint.mode === "local") {
    return localWinCall(cmd, args, timeoutMs);
  }

  // Reuse active SSH loopback tunnel immediately if one is already up for this host
  const tunnelKey = endpoint.ssh_host ? `${endpoint.ssh_host}:${endpoint.port || DEFAULT_PORT}` : null;
  const activeTunnel = tunnelKey ? sshTunnels.get(tunnelKey) : null;
  if (activeTunnel && activeTunnel.proc && !activeTunnel.proc.killed && activeTunnel.proc.exitCode === null) {
    const tUrl = await activeTunnel.readyPromise;
    if (tUrl) {
      const tr = await httpRpcOnce(tUrl, endpoint.token, cmd, args, timeoutMs);
      if (!tr.unreachable) return tr;
    }
  }

  const direct = await httpRpcOnce(endpoint.url, endpoint.token, cmd, args, timeoutMs);
  if (!direct.unreachable || !endpoint.ssh_host) return direct;

  // Automatic fallback to encrypted SSH loopback tunnel (handles macOS launchd Local Network privacy & NAT/firewall!)
  const tunUrl = await ensureSshTunnel(endpoint);
  if (!tunUrl) return direct;
  return httpRpcOnce(tunUrl, endpoint.token, cmd, args, timeoutMs);
}

// ── Semantic Element Matching (same scoring model as macOS & Android) ──────────
export function matchWinElement(elements = [], { element_index, label, name, role, automation_id, near, nth = 0 } = {}) {
  if (!Array.isArray(elements) || !elements.length) return null;
  if (element_index !== undefined && element_index !== null) {
    const wantI = Number(element_index);
    const byI = elements.find((e) => Number(e.i) === wantI);
    if (byI) return byI;
  }
  if (automation_id) {
    const wantAid = fold(automation_id);
    const byAid = elements.find((e) => fold(e.automation_id) === wantAid);
    if (byAid) return byAid;
  }
  const wantLbl = fold(label || name || "");
  const wantRole = fold(role || "");
  const nearLbl = fold(near || "");

  let anchor = null;
  if (nearLbl) {
    anchor = elements.find((e) => fold(e.label).includes(nearLbl) || fold(e.value).includes(nearLbl)) || null;
  }

  const scored = [];
  for (let pos = 0; pos < elements.length; pos++) {
    const e = elements[pos];
    if (wantRole) {
      const er = fold(e.role), ect = fold(e.control_type);
      const roleHit = er === wantRole || er.includes(wantRole) || ect === wantRole || ect.includes(wantRole)
        || (wantRole === "button" && er === "axbutton")
        || ((wantRole === "textfield" || wantRole === "edit" || wantRole === "input") && er === "axtextfield")
        || (wantRole === "checkbox" && er === "axcheckbox");
      if (!roleHit) continue;
    }
    const elLbl = fold(e.label);
    const elVal = fold(e.value);
    const elAid = fold(e.automation_id);
    let score = 0;
    if (wantLbl) {
      if (elLbl === wantLbl) score += 100;
      else if (elLbl.startsWith(wantLbl)) score += 75;
      else if (elLbl.includes(wantLbl)) score += 55;
      else if (elAid === wantLbl) score += 85;
      else if (elVal === wantLbl) score += 60;
      else if (elVal.includes(wantLbl)) score += 35;
      else continue;
    } else if (!wantRole) {
      continue;
    } else {
      score += 10;
    }
    if (e.enabled !== false) score += 5;
    if (anchor && e.cx !== undefined && anchor.cx !== undefined) {
      const dist = Math.hypot((e.cx || 0) - (anchor.cx || 0), (e.cy || 0) - (anchor.cy || 0));
      score += Math.max(0, 40 - dist / 15);
    }
    scored.push({ e, score, pos });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score || a.pos - b.pos);
  return (scored[Math.max(0, Number(nth) || 0)] || scored[0]).e;
}

// ── Vision OCR Helper on Captured Windows Screenshot (macOS Apple Silicon vi-VN+en-US!) ──
async function ocrCapturedFrame(cap, { roi = null, group_blocks = false, languages = ["vi-VN", "en-US"], accurate = true, query = "" } = {}) {
  if (!cap?.ok || !cap.image_base64) return null;
  if (process.platform !== "darwin" || !(await coreV2Ready())) return null;
  const tmpFile = join(tmpdir(), `river-win-ocr-${process.pid}-${Date.now()}.jpg`);
  try {
    writeFileSync(tmpFile, Buffer.from(cap.image_base64, "base64"));
    const o = await v2FileOcr({ path: tmpFile, accurate, groupBlocks: !!group_blocks, roi, languages, query });
    if (!o?.ok) return null;
    const origW = Number(cap.orig_width || cap.width || 1);
    const origH = Number(cap.orig_height || cap.height || 1);
    const capX = Number(cap.frame?.x || 0);
    const capY = Number(cap.frame?.y || 0);
    const elements = (o.items || []).map((it, idx) => {
      const rx = Number(it.rx ?? 0.5);
      const ry = Number(it.ry ?? 0.5);
      const cx = Math.round(rx * origW);
      const cy = Math.round(ry * origH);
      return {
        i: idx + 1,
        role: "AXOCRText",
        control_type: "OCRText",
        label: String(it.text || "").trim(),
        confidence: it.confidence,
        cx, cy, rx, ry,
        frame: { x: capX + cx - 12, y: capY + cy - 8, w: 24, h: 16 },
        local_frame: { x: cx - 12, y: cy - 8, w: 24, h: 16 },
        enabled: true,
      };
    });
    return {
      elements,
      texts: elements.map((e) => e.label).filter(Boolean),
      blocks: o.blocks || [],
      ocr_ms: o.ms,
    };
  } finally {
    try { if (existsSync(tmpFile)) unlinkSync(tmpFile); } catch {}
  }
}

// ── Public RIVER CUA API Implementations for Windows ───────────────────────────
export async function windowsTargets() {
  const results = [];
  if (process.platform === "win32") {
    const ep = { ok: true, mode: "local", alias: "local", app: "" };
    const st = await winRpc(ep, "status", {}, 5_000);
    const ws = st?.ok ? await winRpc(ep, "windows", {}, 5_000) : null;
    results.push({ alias: "local", mode: "local", online: !!st?.ok, status: st, windows: ws?.windows || [] });
  }
  const cfg = loadHostsConfig();
  for (const [alias] of Object.entries(cfg.hosts || {})) {
    const ep = resolveWindowsEndpoint({ mode: "remote", host: alias, app: "" });
    const st = ep.ok ? await winRpc(ep, "status", {}, 4_000) : { ok: false, error: ep.error };
    const ws = st?.ok ? await winRpc(ep, "windows", {}, 5_000) : null;
    results.push({ alias, mode: "remote", url: ep.url, online: !!st?.ok, status: st, windows: ws?.windows || [] });
  }
  return {
    ok: true,
    backend: "windows_uia",
    count: results.length,
    online_count: results.filter((r) => r.online).length,
    targets: results,
  };
}

export async function windowsObserve(args = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };

  const targetApp = ep.app || "";
  const baseReq = {
    ...(targetApp ? { app: targetApp } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(args.window_id ? { window_id: Number(args.window_id) } : {}),
  };

  // Explicit screenshot mode
  if (args.image) {
    return windowsLook(args);
  }

  // 1. Native Windows UIAutomation Tree (unless caller forces pure OCR)
  let tree = null;
  if (!args.ocr) {
    tree = await winRpc(ep, "tree", {
      ...baseReq,
      max_elements: Number(args.max_elements) || 400,
      ...(args.max_depth ? { max_depth: Number(args.max_depth) } : {}),
      ...(args.query ? { query: String(args.query) } : {}),
      ...(Array.isArray(args.roi) && args.roi.length === 4 ? { roi: args.roi.map(Number) } : {}),
    }, 20_000);
  }

  // 2. Vision OCR path (forced `ocr:true` OR automatic fallback on opaque/canvas Windows apps with < 2 UIA elements!)
  const needOcr = Boolean(args.ocr) || (tree?.ok && (tree.elements?.length || 0) < 2 && !args.query);
  if (needOcr) {
    const cap = await winRpc(ep, "capture", {
      ...baseReq,
      ...(tree?.window_id ? { window_id: tree.window_id } : {}),
      max_dim: 1600,
      quality: 85,
      return_b64: true,
    }, 15_000);
    const ocrRes = await ocrCapturedFrame(cap, {
      roi: args.roi,
      group_blocks: args.group_blocks,
      languages: args.languages,
      accurate: args.accurate !== false,
      query: args.query || "",
    });
    if (ocrRes && (args.ocr || ocrRes.elements.length > (tree?.elements?.length || 0))) {
      const snapKey = `${ep.alias}:${cap.window_id || 0}`;
      const out = {
        ok: true,
        tier: 2,
        backend: "windows_uia",
        via: "windows_capture+vision_ocr",
        host: ep.alias,
        app: tree?.app || targetApp || "windows",
        title: tree?.title || args.title || "",
        window_id: cap.window_id || tree?.window_id || 0,
        frame: cap.frame || tree?.frame || null,
        elements: ocrRes.elements,
        texts: ocrRes.texts,
        ...(ocrRes.blocks?.length ? { blocks: ocrRes.blocks } : {}),
        captcha_detected: WIN_CAPTCHA_RE.test(ocrRes.texts.join(" ")),
        ms: Date.now() - t0,
      };
      lastSnapshots.set(snapKey, { ...out, at: Date.now() });
      lastSnapshots.set(`${ep.alias}:last`, { ...out, at: Date.now() });
      return out;
    }
  }

  if (!tree?.ok) {
    // Include open windows list on window_not_found to help the caller pick the exact title!
    const ws = await winRpc(ep, "windows", {}, 5_000).catch(() => null);
    return {
      ok: false,
      tier: 2,
      backend: "windows_uia",
      host: ep.alias,
      error: tree?.error || "windows observe failed",
      ...(ws?.ok ? { open_windows: (ws.windows || []).slice(0, 20).map((w) => ({ window_id: w.window_id, app: w.app, title: w.title })) } : {}),
      ms: Date.now() - t0,
    };
  }

  const texts = Array.isArray(tree.texts) ? tree.texts : [];
  const snapKey = `${ep.alias}:${tree.window_id || 0}`;
  const out = {
    ok: true,
    tier: 2,
    backend: "windows_uia",
    via: "windows_uia",
    host: ep.alias,
    app: tree.app || targetApp || "",
    title: tree.title || "",
    window_id: tree.window_id,
    pid: tree.pid,
    frame: tree.frame,
    elements: tree.elements || [],
    texts,
    captcha_detected: WIN_CAPTCHA_RE.test(texts.join(" ")),
    ms: Date.now() - t0,
  };
  lastSnapshots.set(snapKey, { ...out, at: Date.now() });
  lastSnapshots.set(`${ep.alias}:last`, { ...out, at: Date.now() });
  return out;
}

export async function windowsLook(args = {}, looksDir = null) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };

  const cap = await winRpc(ep, "capture", {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(args.window_id ? { window_id: Number(args.window_id) } : {}),
    full_screen: Boolean(args.full_screen || (!ep.app && !args.title && !args.window_id)),
    max_dim: Number(args.max_dim) || 1280,
    quality: Number(args.quality) || 78,
    return_b64: true,
  }, 15_000);

  if (!cap?.ok) return { ok: false, tier: 2, backend: "windows_uia", host: ep.alias, error: cap?.error || "capture failed" };

  let savedPath = null;
  let lookId = null;
  if (looksDir && cap.image_base64) {
    try {
      mkdirSync(looksDir, { recursive: true });
      lookId = `win-${Date.now()}`;
      savedPath = join(looksDir, `${lookId}.jpg`);
      writeFileSync(savedPath, Buffer.from(cap.image_base64, "base64"));
    } catch {}
  }
  return {
    ok: true,
    tier: 2,
    backend: "windows_uia",
    via: cap.via || "printwindow",
    host: ep.alias,
    window_id: cap.window_id,
    width: cap.width,
    height: cap.height,
    frame: cap.frame,
    image_base64: cap.image_base64,
    image_mime: "image/jpeg",
    image_bytes: cap.bytes,
    ...(lookId ? { look_id: lookId, path: savedPath } : {}),
    ms: Date.now() - t0,
  };
}

async function resolveTargetControl(ep, args) {
  const snapKey = args.window_id ? `${ep.alias}:${args.window_id}` : `${ep.alias}:last`;
  let snap = lastSnapshots.get(snapKey);
  const freshEnough = snap && (Date.now() - snap.at < 12_000) && (!ep.app || fold(snap.app).includes(fold(ep.app)) || fold(snap.title).includes(fold(ep.app)));

  if (!freshEnough || (args.element_index === undefined && (args.label || args.name || args.role || args.automation_id))) {
    const obs = await windowsObserve({ app: args.app, title: args.title, window_id: args.window_id, ocr: args.ocr });
    if (obs.ok) snap = obs;
  }
  if (!snap) return { snap: null, el: null };
  const el = matchWinElement(snap.elements, {
    element_index: args.element_index,
    label: args.label,
    name: args.name,
    role: args.role,
    automation_id: args.automation_id,
    near: args.near || args.near_text,
    nth: args.nth,
  });
  return { snap, el };
}

export async function windowsClick(args = {}, { gate = null } = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };

  // Batch click sequence (`labels` or `sequence`)
  if ((Array.isArray(args.labels) && args.labels.length) || (Array.isArray(args.sequence) && args.sequence.length)) {
    const items = Array.isArray(args.labels) && args.labels.length
      ? args.labels.map((l) => ({ label: String(l) }))
      : args.sequence.map((i) => ({ element_index: Number(i) }));
    const results = [];
    for (const it of items) {
      const r = await windowsClick({ ...args, ...it, labels: undefined, sequence: undefined, observe_after: false }, { gate });
      results.push(r);
      if (!r.ok) return { ok: false, tier: 2, backend: "windows_uia", completed: results.length - 1, results, error: r.error, ms: Date.now() - t0 };
      await sleep(30);
    }
    const after = args.observe_after ? await windowsObserve({ app: args.app, title: args.title, window_id: args.window_id }) : null;
    return { ok: true, tier: 2, backend: "windows_uia", host: ep.alias, clicked_count: results.length, ...(after?.ok ? { after } : {}), ms: Date.now() - t0 };
  }

  let targetEl = null;
  let targetSnap = null;
  const hasSemantic = args.element_index !== undefined || args.label || args.name || args.role || args.automation_id;
  if (hasSemantic) {
    const res = await resolveTargetControl(ep, args);
    targetSnap = res.snap;
    targetEl = res.el;
    if (!targetEl) {
      return {
        ok: false, tier: 2, backend: "windows_uia", host: ep.alias,
        error: `element not found in Windows UIA tree (${args.label || args.name || args.automation_id || `#${args.element_index}`})`,
      };
    }
  }

  if (gate) {
    const blocked = await gate({
      tool: "ui_click", op: "click",
      app: targetSnap?.app || ep.app || ep.alias,
      label: targetEl?.label || args.label || args.name || "",
      role: targetEl?.role || args.role || "AXButton",
    });
    if (blocked) return blocked;
  }

  const req = {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(targetSnap?.window_id || args.window_id ? { window_id: Number(targetSnap?.window_id || args.window_id) } : {}),
    button: args.button === "right" ? "right" : "left",
    double: Boolean(args.double),
    hover: Boolean(args.hover),
    ...(args.hold_ms ? { hold_ms: Number(args.hold_ms) } : {}),
    ...(Array.isArray(args.modifiers) && args.modifiers.length ? { modifiers: args.modifiers } : {}),
  };

  if (targetEl) {
    if (targetEl.role === "AXOCRText") {
      req.rx = targetEl.rx;
      req.ry = targetEl.ry;
      req.background_first = false;
    } else {
      req.element_index = targetEl.i;
    }
  } else if (args.rx !== undefined && args.ry !== undefined) {
    req.rx = Number(args.rx); req.ry = Number(args.ry);
  } else if (args.x !== undefined && args.y !== undefined) {
    req.x = Number(args.x); req.y = Number(args.y);
    if (args.screen) req.screen = true;
  } else {
    return { ok: false, tier: 2, backend: "windows_uia", error: "click requires element_index, label, x/y, or rx/ry" };
  }

  const r = await winRpc(ep, "click", req, 12_000);
  if (!r?.ok) return { ok: false, tier: 2, backend: "windows_uia", host: ep.alias, error: r?.error || "windows click failed" };
  const after = args.observe_after ? await windowsObserve({ app: args.app, title: args.title, window_id: r.window_id || args.window_id }) : null;
  return {
    ...r,
    ok: true,
    tier: 2,
    backend: "windows_uia",
    host: ep.alias,
    ...(targetEl?.label ? { label: targetEl.label } : {}),
    ...(after?.ok ? { after } : {}),
    ms: Date.now() - t0,
  };
}

export async function windowsType(args = {}, { gate = null } = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };

  const text = String(args.text ?? "");
  let targetEl = null;
  let targetSnap = null;
  if (args.element_index !== undefined || args.label || args.name || args.role || args.automation_id || args.near) {
    const res = await resolveTargetControl(ep, { ...args, role: args.role || undefined });
    targetSnap = res.snap;
    targetEl = res.el;
    if (!targetEl) {
      return { ok: false, tier: 2, backend: "windows_uia", host: ep.alias, error: `input field not found (${args.label || args.name || `#${args.element_index}`})` };
    }
  }

  // Layer 1 JS Password Guard (native C# engine also enforces IsPassword=true independently!)
  if (targetEl?.password || /password|mật\s*khẩu|passcode|pin\s*code/i.test(`${targetEl?.label || ""} ${targetEl?.automation_id || ""}`)) {
    return {
      ok: false, tier: 2, backend: "windows_uia", blocked: true, secret_field: true,
      error: `Blocked: "${targetEl?.label || "password field"}" is a secret/password field. Ask the owner to enter credentials directly.`,
    };
  }

  if (gate) {
    const blocked = await gate({
      tool: "ui_type", op: args.press_enter ? "send" : "type",
      app: targetSnap?.app || ep.app || ep.alias,
      label: targetEl?.label || args.label || "",
      role: targetEl?.role || "AXTextField",
      keys: args.press_enter ? ["return"] : undefined,
    });
    if (blocked) return blocked;
  }

  const req = {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(targetSnap?.window_id || args.window_id ? { window_id: Number(targetSnap?.window_id || args.window_id) } : {}),
    ...(targetEl && targetEl.role !== "AXOCRText" ? { element_index: targetEl.i } : {}),
    text,
    replace: Boolean(args.replace),
    press_enter: Boolean(args.press_enter),
  };

  // If targeting OCR text box, click it first so focus lands cleanly before typing
  if (targetEl?.role === "AXOCRText") {
    await winRpc(ep, "click", { ...req, rx: targetEl.rx, ry: targetEl.ry, background_first: false }, 8_000);
    await sleep(60);
  }

  const r = await winRpc(ep, "type", req, Math.max(12_000, text.length * 15 + 6_000));
  if (!r?.ok) return { ...r, ok: false, tier: 2, backend: "windows_uia", host: ep.alias };
  const after = args.observe_after ? await windowsObserve({ app: args.app, title: args.title, window_id: r.window_id || args.window_id }) : null;
  return {
    ...r,
    ok: true,
    tier: 2,
    backend: "windows_uia",
    host: ep.alias,
    ...(after?.ok ? { after } : {}),
    ms: Date.now() - t0,
  };
}

export async function windowsKey(args = {}, { gate = null } = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };

  const keys = Array.isArray(args.keys) ? args.keys.map(String) : String(args.keys || "").split("+").map((s) => s.trim()).filter(Boolean);
  if (!keys.length) return { ok: false, tier: 2, backend: "windows_uia", error: "keys required" };

  if (gate) {
    const blocked = await gate({ tool: "ui_key", op: "key", app: ep.app || ep.alias, keys });
    if (blocked) return blocked;
  }

  const r = await winRpc(ep, "key", {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(args.window_id ? { window_id: Number(args.window_id) } : {}),
    keys,
    times: Number(args.times) || 1,
    global: Boolean(args.global),
  }, 12_000);
  return { ...r, tier: 2, backend: "windows_uia", host: ep.alias, ms: Date.now() - t0 };
}

export async function windowsMenu(args = {}, { gate = null } = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };
  const path = Array.isArray(args.path) ? args.path.map(String) : String(args.path || "").split(/\s*>\s*/).filter(Boolean);
  if (!path.length) return { ok: false, tier: 2, backend: "windows_uia", error: "menu path required" };

  if (gate) {
    const blocked = await gate({ tool: "ui_menu", op: "menu", app: ep.app || ep.alias, label: path[path.length - 1], path: path.join(" > "), role: "AXMenuItem" });
    if (blocked) return blocked;
  }
  const r = await winRpc(ep, "menu", {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(args.window_id ? { window_id: Number(args.window_id) } : {}),
    path,
  }, 15_000);
  return { ...r, tier: 2, backend: "windows_uia", host: ep.alias, ms: Date.now() - t0 };
}

export async function windowsScroll(args = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };

  const r = await winRpc(ep, "scroll", {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(args.window_id ? { window_id: Number(args.window_id) } : {}),
    direction: String(args.direction || "down").toLowerCase(),
    amount: Number(args.amount) || 5,
    ...(args.rx !== undefined ? { rx: Number(args.rx) } : {}),
    ...(args.ry !== undefined ? { ry: Number(args.ry) } : {}),
  }, 12_000);
  return { ...r, tier: 2, backend: "windows_uia", host: ep.alias, ms: Date.now() - t0 };
}

export async function windowsDrag(args = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };

  const req = {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(args.window_id ? { window_id: Number(args.window_id) } : {}),
    ...(args.steps ? { steps: Number(args.steps) } : {}),
    ...(args.duration_ms ? { duration_ms: Number(args.duration_ms) } : {}),
    ...(Array.isArray(args.modifiers) ? { modifiers: args.modifiers } : {}),
  };
  if (args.rx1 !== undefined && args.ry1 !== undefined && args.rx2 !== undefined && args.ry2 !== undefined) {
    req.rx1 = Number(args.rx1); req.ry1 = Number(args.ry1);
    req.rx2 = Number(args.rx2); req.ry2 = Number(args.ry2);
  } else if (Array.isArray(args.from) && Array.isArray(args.to)) {
    req.x1 = Number(args.from[0]); req.y1 = Number(args.from[1]);
    req.x2 = Number(args.to[0]); req.y2 = Number(args.to[1]);
  } else {
    return { ok: false, tier: 2, backend: "windows_uia", error: "drag requires from/to or rx1/ry1/rx2/ry2" };
  }
  const r = await winRpc(ep, "drag", req, 15_000);
  return { ...r, tier: 2, backend: "windows_uia", host: ep.alias, ms: Date.now() - t0 };
}

export async function windowsZoom(args = {}) {
  const dir = String(args.direction || "in").toLowerCase();
  const key = dir === "out" ? "-" : (dir === "reset" ? "0" : "=");
  return windowsKey({ ...args, keys: ["ctrl", key], times: Number(args.steps) || 1 });
}

export async function windowsLaunch(args = {}, { gate = null } = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };
  const target = String(args.target || args.url || args.uri || ep.app || "").trim();
  if (!target) return { ok: false, tier: 2, backend: "windows_uia", error: "target (executable path, app name, or https URL) required" };
  if (BLOCKED_WIN_SCHEMES.test(target)) {
    return { ok: false, tier: 2, backend: "windows_uia", blocked: true, error: `Blocked unsafe URI scheme in Windows launch: ${target.split(":")[0]}` };
  }
  if (gate) {
    const blocked = await gate({ tool: "ui_deep_link", op: "launch", app: ep.alias, label: target });
    if (blocked) return blocked;
  }
  const r = await winRpc(ep, "launch", { target, args: String(args.args || ""), wait_ms: Number(args.wait_ms ?? 600) }, 15_000);
  return { ...r, tier: 2, backend: "windows_uia", host: ep.alias, ms: Date.now() - t0 };
}

export async function windowsWindowControl(args = {}) {
  const t0 = Date.now();
  const parsed = parseWindowsTarget(args.app);
  const ep = resolveWindowsEndpoint(parsed);
  if (!ep.ok) return { ok: false, tier: 2, backend: "windows_uia", error: ep.error };
  const r = await winRpc(ep, "window_control", {
    ...(ep.app ? { app: ep.app } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(args.window_id ? { window_id: Number(args.window_id) } : {}),
    op: String(args.op || "focus"),
    ...(args.x !== undefined ? { x: Number(args.x) } : {}),
    ...(args.y !== undefined ? { y: Number(args.y) } : {}),
    ...(args.w !== undefined ? { w: Number(args.w) } : {}),
    ...(args.h !== undefined ? { h: Number(args.h) } : {}),
  }, 10_000);
  return { ...r, tier: 2, backend: "windows_uia", host: ep.alias, ms: Date.now() - t0 };
}

// ── Multi-Step Semantic Pipeline (`steps`) on Windows ──────────────────────────
export async function windowsSteps(args = {}, { gate = null } = {}) {
  const t0 = Date.now();
  const steps = Array.isArray(args.steps) ? args.steps : [];
  if (!steps.length) return { ok: false, tier: 2, backend: "windows_uia", error: "steps array is required" };
  const stopOnError = args.stop_on_error !== false;
  const delayMs = Math.max(0, Number(args.delay_ms) || 0);
  const results = [];

  for (let idx = 0; idx < steps.length; idx++) {
    const raw = steps[idx] || {};
    const op = String(
      raw.action
      || (raw.click !== undefined ? "click"
        : raw.type !== undefined ? "type"
        : raw.key !== undefined ? "key"
        : raw.menu !== undefined ? "menu"
        : raw.scroll !== undefined ? "scroll"
        : raw.drag !== undefined ? "drag"
        : raw.wait_for !== undefined ? "wait_for"
        : raw.sleep !== undefined ? "sleep"
        : raw.observe !== undefined ? "observe"
        : raw.launch !== undefined ? "launch"
        : raw.window_control !== undefined ? "window_control"
        : "")
    ).toLowerCase();

    let r;
    const base = { app: raw.app || args.app, title: raw.title || args.title, window_id: raw.window_id || args.window_id };
    if (op === "click") {
      const p = typeof raw.click === "string" ? { label: raw.click } : (typeof raw.click === "object" ? raw.click : raw);
      r = await windowsClick({ ...base, ...raw, ...p, observe_after: false }, { gate });
    } else if (op === "type") {
      const p = typeof raw.type === "string" ? { text: raw.type } : (typeof raw.type === "object" ? raw.type : raw);
      r = await windowsType({ ...base, ...raw, ...p, observe_after: false }, { gate });
    } else if (op === "key") {
      const p = typeof raw.key === "string" || Array.isArray(raw.key) ? { keys: raw.key } : (typeof raw.key === "object" ? raw.key : raw);
      r = await windowsKey({ ...base, ...raw, ...p }, { gate });
    } else if (op === "menu") {
      const p = typeof raw.menu === "string" || Array.isArray(raw.menu) ? { path: raw.menu } : (typeof raw.menu === "object" ? raw.menu : raw);
      r = await windowsMenu({ ...base, ...raw, ...p }, { gate });
    } else if (op === "scroll") {
      const p = typeof raw.scroll === "string" ? { direction: raw.scroll } : (typeof raw.scroll === "object" ? raw.scroll : raw);
      r = await windowsScroll({ ...base, ...raw, ...p });
    } else if (op === "drag") {
      const p = typeof raw.drag === "object" ? raw.drag : raw;
      r = await windowsDrag({ ...base, ...raw, ...p });
    } else if (op === "launch") {
      const target = typeof raw.launch === "string" ? raw.launch : (raw.target || raw.launch?.target);
      r = await windowsLaunch({ ...base, ...raw, target }, { gate });
    } else if (op === "window_control") {
      const p = typeof raw.window_control === "string" ? { op: raw.window_control } : (typeof raw.window_control === "object" ? raw.window_control : raw);
      r = await windowsWindowControl({ ...base, ...raw, ...p });
    } else if (op === "sleep") {
      await sleep(Math.min(10_000, Math.max(10, Number(raw.sleep ?? raw.ms ?? 250))));
      r = { ok: true, slept_ms: Number(raw.sleep ?? raw.ms ?? 250) };
    } else if (op === "observe") {
      r = await windowsObserve({ ...base, ...(typeof raw.observe === "object" ? raw.observe : raw) });
    } else if (op === "wait_for") {
      const want = fold(typeof raw.wait_for === "string" ? raw.wait_for : (raw.text || raw.label || ""));
      const deadline = Date.now() + Math.min(20_000, Math.max(500, Number(raw.timeout_ms) || 5_000));
      r = { ok: false, error: `wait_for timed out (${want})` };
      while (Date.now() < deadline) {
        const obs = await windowsObserve(base);
        if (obs.ok && JSON.stringify(obs.texts || []).toLowerCase().includes(want)) {
          r = { ok: true, found: want, elapsed_ms: Date.now() - t0 };
          break;
        }
        await sleep(300);
      }
    } else {
      r = { ok: false, error: `unsupported Windows step op: ${op || "(empty)"}` };
    }

    results.push({ step: idx + 1, op, ok: !!r?.ok, ...(r?.via ? { via: r.via } : {}), ...(r?.error ? { error: r.error } : {}) });
    if (!r?.ok && stopOnError) {
      return { ok: false, tier: 2, backend: "windows_uia", failed_step: idx + 1, error: r?.error || "step failed", steps: results, ms: Date.now() - t0 };
    }
    if (delayMs > 0 && idx + 1 < steps.length) await sleep(delayMs);
  }

  const after = args.observe_after !== false ? await windowsObserve({ app: args.app, title: args.title, window_id: args.window_id }) : null;
  return {
    ok: true,
    tier: 2,
    backend: "windows_uia",
    completed: results.length,
    steps: results,
    ...(after?.ok ? { after } : {}),
    ms: Date.now() - t0,
  };
}

// ── Continuous Scroll-Extract-Dedup Stream Engine on Windows ───────────────────
export async function windowsStream(args = {}) {
  const t0 = Date.now();
  const maxScrolls = Math.max(1, Math.min(120, Number(args.max_scrolls) || 20));
  const maxItems = Math.max(1, Math.min(500, Number(args.max_items) || 80));
  const paceMs = Math.max(120, Math.min(5000, Number(args.pace_ms) || 450));
  const timeoutMs = Math.max(5_000, Math.min(300_000, Number(args.timeout_ms) || 90_000));
  const stopRe = args.stop_on_regex ? new RegExp(args.stop_on_regex, "iu") : null;
  const stopTxt = args.stop_on_text ? fold(args.stop_on_text) : "";

  const seen = new Set();
  const items = [];
  let stopReason = "max_scrolls";
  let staleCount = 0;
  let scrolls = 0;

  for (let s = 0; s <= maxScrolls; s++) {
    if (Date.now() - t0 > timeoutMs) { stopReason = "timeout"; break; }
    const obs = await windowsObserve({
      app: args.app, title: args.title, window_id: args.window_id,
      roi: args.roi, ocr: args.ocr, group_blocks: args.group_blocks !== false, languages: args.languages,
    });
    if (!obs.ok) return { ok: false, tier: 2, backend: "windows_uia", error: obs.error, items, scrolls, ms: Date.now() - t0 };

    if (obs.captcha_detected) {
      return {
        ok: false, tier: 2, backend: "windows_uia", captcha_detected: true, stop_reason: "captcha_kill_switch",
        error: "CAPTCHA / anti-bot screen detected on Windows target — stopped immediately per safety policy.",
        items, scrolls, ms: Date.now() - t0,
      };
    }

    const candidates = (obs.blocks?.length ? obs.blocks.map((b) => b.text) : (obs.texts || [])).map(norm).filter((t) => t.length >= 2);
    let addedThisScreen = 0;
    let hitStop = false;
    for (const txt of candidates) {
      if ((stopTxt && fold(txt).includes(stopTxt)) || (stopRe && stopRe.test(txt))) hitStop = true;
      const hash = createHash("sha1").update(fold(txt)).digest("hex").slice(0, 12);
      if (seen.has(hash)) continue;
      seen.add(hash);
      items.push({ id: hash, text: txt, screen: s });
      addedThisScreen++;
      if (items.length >= maxItems) break;
    }

    if (hitStop) { stopReason = "stop_condition_matched"; break; }
    if (items.length >= maxItems) { stopReason = "max_items"; break; }
    if (addedThisScreen === 0 && s > 0) {
      staleCount++;
      if (staleCount >= 2) { stopReason = "end_of_scroll"; break; }
    } else {
      staleCount = 0;
    }

    if (s < maxScrolls) {
      await windowsScroll({ app: args.app, title: args.title, window_id: obs.window_id, direction: args.direction || "down", amount: Number(args.amount) || 5 });
      scrolls++;
      await sleep(paceMs);
    }
  }

  return {
    ok: true,
    tier: 2,
    backend: "windows_uia",
    stop_reason: stopReason,
    scrolls,
    count: items.length,
    items,
    ms: Date.now() - t0,
  };
}
