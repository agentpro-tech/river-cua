// river-ax: persistent native macOS Accessibility & background input helper (native/river-ax.swift).
// Communicates via newline-delimited JSON over stdio.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { axBin, agentTitle } from "./context.js";

const bin = () => axBin();

let proc = null, buf = "", nextId = 1;
const SILENT_MS = Number(process.env.RIVER_AX_SILENT_MS) || 5_000;
let lastOutAt = 0, stuckAt = 0, watch = null;
let trusted = null, checkedAt = 0;
const waiting = new Map();

function finishAll(error) {
  for (const [, w] of waiting) { clearTimeout(w.timer); w.resolve({ ok: false, error }); }
  waiting.clear();
}

let killedLogAt = 0;
function start() {
  if (proc) return proc;
  if (process.platform !== "darwin") return null;
  if (!existsSync(bin())) return null;
  const p = spawn(bin(), [], { stdio: ["pipe", "pipe", "ignore"] });
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (d) => {
    lastOutAt = Date.now(); stuckAt = 0;
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let j; try { j = JSON.parse(line); } catch { continue; }
      const w = waiting.get(j.id);
      if (w) { waiting.delete(j.id); clearTimeout(w.timer); w.resolve(j); }
    }
  });
  p.stdin.on("error", () => {});
  const born = Date.now();
  const dead = (code, sig) => {
    if (proc === p) { proc = null; buf = ""; stuckAt = 0; clearTimeout(watch); watch = null; }
    const killed = sig === "SIGKILL" && Date.now() - born < 2_000;
    if (killed && Date.now() - killedLogAt > 60_000) {
      killedLogAt = Date.now();
      console.warn(`[ax] macOS killed ${bin()} at launch (code signature mismatch): rebuild with \`river-cua build\` (never overwrite a running binary in-place)`);
    }
    finishAll(killed ? "river-ax killed by macOS at launch (code signature mismatch; run `river-cua build`)" : "river-ax exited");
  };
  p.on("exit", dead);
  p.on("error", dead);
  proc = p;
  return p;
}

function armWatch(ms) {
  watch = setTimeout(() => {
    watch = null;
    if (!proc || !stuckAt) return;
    const left = SILENT_MS - (Date.now() - stuckAt);
    if (left > 0) return armWatch(left);
    try { proc.kill(); } catch {}
  }, ms);
  watch.unref?.();
}

// Timestamp of the last real HID event dispatched by river-ax (for owner-active collision checks).
let lastHidAt = 0;
export const lastHidSentAt = () => lastHidAt;

export function axCall(cmd, args = {}, timeoutMs = 3_000) {
  if (args?.route === "hid") lastHidAt = Date.now();
  return new Promise((resolve) => {
    if (process.platform !== "darwin") {
      return resolve({ ok: false, error: `river-ax is macOS-only (current platform: ${process.platform})` });
    }
    const p = start();
    if (!p) return resolve({ ok: false, error: "river-ax is not built. Run `river-cua build` (requires Xcode Command Line Tools)." });
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ ok: false, error: `river-ax ${cmd} took longer than ${timeoutMs} ms` });
      if (proc === p && !stuckAt) stuckAt = Date.now();
      if (!watch) armWatch(SILENT_MS);
    }, timeoutMs);
    waiting.set(id, { resolve, timer });
    p.stdin.write(JSON.stringify({ id, cmd, ...args }) + "\n");
  });
}

export async function axReady() {
  if (process.platform !== "darwin") return false;
  if (trusted === true) return true;
  if (trusted === false && Date.now() - checkedAt < 30_000) return false;
  checkedAt = Date.now();
  if (trusted === false && proc) { try { proc.kill(); } catch {} proc = null; }
  const r = await axCall("trusted", {}, 2_000);
  trusted = r.ok === true && r.trusted === true;
  return trusted;
}

export function axStatus() {
  return { built: existsSync(bin()), trusted, bin: bin() };
}

export function mountAx(app) {
  app.get("/ax/status", async (_req, res) => { await axReady(); res.json({ ok: true, ...axStatus() }); });
  app.post("/ax/prompt", async (_req, res) => {
    const r = await axCall("trusted", { prompt: true }, 3_000);
    trusted = r.ok === true && r.trusted === true; checkedAt = Date.now();
    res.json({ ok: true, trusted, ...(trusted ? {} : { next: `System Settings > Privacy & Security > Accessibility > ${agentTitle()}: on` }) });
  });
}
