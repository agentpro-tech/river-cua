// RIVER CUA 4.3 (P1) — Universal Android ADB Backend (`app: "android:<serial>"` / `"android"`)
// Zero external npm dependencies · 0% touch on Mac mouse, keyboard, or display · Parallel multi-device 24/7!
// Shares the EXACT same RIVER CUA MCP tools (`cua_observe`, `cua_act`, `cua_verify`), Consequence Gate,
// password-field hard-block, and CAPTCHA/anti-bot kill-switch as macOS windows.
import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { v2FileOcr, coreV2Ready } from "./core-v2.js";

const execFileAsync = promisify(execFileCb);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
const fold = (s) => norm(s).toLowerCase();

export const ANDROID_CAPTCHA_RE = /(?<![\p{L}\p{N}_])(captcha|recaptcha|hcaptcha|cloudflare\s+turnstile|verify\s+you\s+are\s+human|are\s+you\s+a\s+robot|unusual\s+traffic|too\s+many\s+requests|access\s+temporarily\s+blocked|xác\s+minh\s+bạn\s+là\s+người|bảo\s+vệ\s+chống\s+bot|tạm\s+khóa\s+tài\s+khoản)(?![\p{L}\p{N}_])/iu;

const BLOCKED_DEEPLINK_SCHEMES = /^(tel|sms|smsto|mms|callto|facetime|content|file):/i;

const ANDROID_KEYCODES = {
  back: 4, escape: 4, esc: 4,
  home: 3,
  recents: 187, overview: 187, app_switch: 187,
  enter: 66, return: 66,
  tab: 61,
  space: 62,
  backspace: 67, delete: 67,
  forwarddelete: 112,
  up: 19, down: 20, left: 21, right: 22,
  pageup: 92, pagedown: 93,
  move_home: 122, move_end: 123,
  menu: 82, search: 84,
  volume_up: 24, volume_down: 25,
  power: 26, wakeup: 224,
  paste: 279, copy: 278, cut: 277,
};

let customExec = null; // injectable runner for deterministic unit/mutation tests
export function _setAndroidExec(fn) { customExec = fn || null; }

const deviceSnapshots = new Map(); // serial -> { elements, texts, size, at, via }
const deviceSizes = new Map();     // serial -> { w, h, at }

export function isAndroidTarget(app) {
  const s = String(app || "").trim();
  return /^(android|adb)(:.*)?$/i.test(s);
}

export function parseAndroidTarget(app) {
  const s = String(app || "").trim();
  const m = /^(?:android|adb)(?::(.+))?$/i.exec(s);
  if (!m) return null;
  const serial = (m[1] || "").trim();
  return { serial: serial || null };
}

export function findAdbBinary() {
  if (process.env.ADB_PATH && existsSync(process.env.ADB_PATH)) return process.env.ADB_PATH;
  const isWin = process.platform === "win32";
  const exe = isWin ? "adb.exe" : "adb";
  const candidates = isWin
    ? [
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", "adb.exe") : "",
        join(homedir(), "AppData", "Local", "Android", "Sdk", "platform-tools", "adb.exe"),
        "C:\\platform-tools\\adb.exe",
      ].filter(Boolean)
    : [
        "/opt/homebrew/bin/adb",
        "/usr/local/bin/adb",
        "/usr/bin/adb",
        join(homedir(), "Library/Android/sdk/platform-tools/adb"),
        join(homedir(), "Android/Sdk/platform-tools/adb"),
      ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return exe;
}

async function runAdb(args, { encoding = "utf8", timeoutMs = 10_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  if (customExec) return customExec(args, { encoding, timeoutMs });
  const bin = findAdbBinary();
  try {
    const res = await execFileAsync(bin, args, { encoding, timeout: timeoutMs, maxBuffer });
    return { ok: true, stdout: res.stdout, stderr: res.stderr };
  } catch (e) {
    if (e?.code === "ENOENT") {
      return {
        ok: false,
        adb_missing: true,
        error: "adb binary not found. Install Android Platform Tools (macOS: `brew install android-platform-tools`, Windows: `winget install Google.PlatformTools`) or set ADB_PATH.",
      };
    }
    return {
      ok: false,
      error: String(e?.stderr || e?.message || e).trim().slice(0, 260),
    };
  }
}

export function parseAdbDevices(stdout) {
  const out = [];
  for (const raw of String(stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const meta = {};
    for (const tok of parts.slice(2)) {
      const idx = tok.indexOf(":");
      if (idx > 0) meta[tok.slice(0, idx)] = tok.slice(idx + 1);
    }
    out.push({
      serial,
      state,
      online: state === "device",
      model: meta.model || null,
      product: meta.product || null,
      device: meta.device || null,
      transport_id: meta.transport_id || null,
    });
  }
  return out;
}

export async function androidDevices() {
  const r = await runAdb(["devices", "-l"], { timeoutMs: 5_000 });
  if (!r.ok) return { ok: false, adb_missing: !!r.adb_missing, error: r.error, devices: [] };
  const devices = parseAdbDevices(r.stdout);
  return {
    ok: true,
    backend: "android_adb",
    count: devices.length,
    online_count: devices.filter((d) => d.online).length,
    devices,
  };
}

async function resolveSerial(app) {
  const parsed = parseAndroidTarget(app);
  if (parsed?.serial) return { ok: true, serial: parsed.serial };
  const d = await androidDevices();
  if (!d.ok) return d;
  const online = d.devices.filter((x) => x.online);
  if (!online.length) {
    return {
      ok: false,
      error: d.devices.length
        ? `no authorized online Android devices (${d.devices.map((x) => `${x.serial}:${x.state}`).join(", ")})`
        : "no Android devices connected via ADB (connect USB/Wi-Fi debugging or specify android:<serial>)",
    };
  }
  return { ok: true, serial: online[0].serial, model: online[0].model };
}

async function getScreenSize(serial) {
  const cached = deviceSizes.get(serial);
  if (cached && Date.now() - cached.at < 60_000) return { w: cached.w, h: cached.h };
  const r = await runAdb(["-s", serial, "shell", "wm", "size"], { timeoutMs: 4_000 });
  if (r.ok) {
    const matches = [...String(r.stdout || "").matchAll(/(\d+)x(\d+)/g)];
    if (matches.length) {
      const last = matches[matches.length - 1];
      const w = Number(last[1]), h = Number(last[2]);
      if (w > 100 && h > 100) {
        deviceSizes.set(serial, { w, h, at: Date.now() });
        return { w, h };
      }
    }
  }
  return { w: 1080, h: 2400 };
}

function unescapeXml(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function mapAndroidRole(cls, { password = false, clickable = false, scrollable = false } = {}) {
  if (password) return "AXSecureTextField";
  const c = String(cls || "").toLowerCase();
  if (c.includes("edittext") || c.includes("autocompletetextview")) return "AXTextField";
  if (c.includes("button") || c.includes("imagebutton")) return "AXButton";
  if (c.includes("checkbox")) return "AXCheckBox";
  if (c.includes("switch") || c.includes("toggle")) return "AXCheckBox";
  if (c.includes("radiobutton")) return "AXRadioButton";
  if (c.includes("textview")) return clickable ? "AXButton" : "AXStaticText";
  if (c.includes("imageview")) return clickable ? "AXButton" : "AXImage";
  if (scrollable || c.includes("recyclerview") || c.includes("scrollview") || c.includes("listview")) return "AXScrollArea";
  return clickable ? "AXButton" : "AXGroup";
}

// Fast zero-dep Android UIAutomator XML parser with exact screen bounds, normalized [0..1] coords, and password redaction!
export function parseUiAutomatorXml(xml, { screenW = 1080, screenH = 2400, roi = null, query = "", maxElements = 350 } = {}) {
  const nodes = [];
  const texts = [];
  const tagRe = /<node\s+([^>]+?)\/?>/g;
  const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  const hasRoi = Array.isArray(roi) && roi.length === 4;
  const [rx0, ry0, rw0, rh0] = hasRoi ? roi.map(Number) : [0, 0, 1, 1];
  const q = fold(query);

  // Infer screen dimensions from root node if larger than default
  let maxXSeen = 0, maxYSeen = 0;
  const rawParsed = [];
  let m;
  while ((m = tagRe.exec(String(xml || ""))) !== null) {
    const attrs = {};
    let am;
    attrRe.lastIndex = 0;
    while ((am = attrRe.exec(m[1])) !== null) {
      attrs[am[1]] = unescapeXml(am[2]);
    }
    const bm = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(attrs.bounds || "");
    if (!bm) continue;
    const x1 = Number(bm[1]), y1 = Number(bm[2]), x2 = Number(bm[3]), y2 = Number(bm[4]);
    const w = Math.max(0, x2 - x1), h = Math.max(0, y2 - y1);
    if (w <= 0 || h <= 0) continue;
    if (x2 > maxXSeen) maxXSeen = x2;
    if (y2 > maxYSeen) maxYSeen = y2;
    rawParsed.push({ attrs, x: x1, y: y1, w, h });
  }
  const W = Math.max(1, maxXSeen || screenW);
  const H = Math.max(1, maxYSeen || screenH);

  let idx = 0;
  for (const item of rawParsed) {
    if (nodes.length >= maxElements) break;
    const a = item.attrs;
    const isPassword = a.password === "true";
    const clickable = a.clickable === "true";
    const scrollable = a.scrollable === "true";
    const enabled = a.enabled !== "false";
    const focused = a.focused === "true";
    const rawText = isPassword ? "" : norm(a.text || "");
    const contentDesc = norm(a["content-desc"] || "");
    const resourceId = norm(a["resource-id"] || "");
    const shortId = resourceId.includes("/") ? resourceId.split("/").pop() : resourceId;
    const label = rawText || contentDesc || (clickable ? shortId : "");
    if (!label && !clickable && !scrollable && !isPassword) continue;

    const cx = Math.round(item.x + item.w / 2);
    const cy = Math.round(item.y + item.h / 2);
    const rx = Number((cx / W).toFixed(4));
    const ry = Number((cy / H).toFixed(4));

    if (hasRoi) {
      if (rx < rx0 || rx > rx0 + rw0 || ry < ry0 || ry > ry0 + rh0) continue;
    }
    if (q) {
      const hay = fold(`${label} ${rawText} ${contentDesc} ${resourceId}`);
      if (!hay.includes(q)) continue;
    }

    const role = mapAndroidRole(a.class, { password: isPassword, clickable, scrollable });
    const el = {
      i: idx++,
      role,
      ...(isPassword ? { subrole: "AXSecureTextField", password: true } : {}),
      class: a.class || "",
      ...(label ? { label: label.slice(0, 140) } : {}),
      ...(rawText ? { value: rawText.slice(0, 240) } : {}),
      ...(resourceId ? { resource_id: resourceId } : {}),
      ...(contentDesc && contentDesc !== rawText ? { content_desc: contentDesc.slice(0, 140) } : {}),
      ...(a.package ? { package: a.package } : {}),
      frame: { x: item.x, y: item.y, w: item.w, h: item.h },
      cx,
      cy,
      rx,
      ry,
      clickable,
      scrollable,
      enabled,
      ...(focused ? { focused: true } : {}),
    };
    nodes.push(el);
    if (!isPassword && (rawText || contentDesc)) {
      const t = rawText || contentDesc;
      if (t && !texts.includes(t)) texts.push(t);
    }
  }
  return { elements: nodes, texts, screen: { w: W, h: H } };
}

function findAndroidElement(elements = [], spec = {}) {
  if (!elements.length) return null;
  const rawIdx = spec.element_index ?? spec.i ?? spec.index;
  if (rawIdx !== undefined && rawIdx !== null && rawIdx !== "") {
    const n = Number(rawIdx);
    if (Number.isFinite(n)) return elements.find((e) => e.i === n) || null;
  }
  const wantRid = fold(spec.resource_id || "");
  const wantLabel = fold(spec.label ?? spec.name ?? spec.text ?? "");
  const wantRole = fold(spec.role || "");
  const nth = Math.max(0, Number(spec.nth) || 0);
  if (!wantRid && !wantLabel && !wantRole) return null;

  const scored = [];
  for (let pos = 0; pos < elements.length; pos++) {
    const e = elements[pos];
    let score = 0;
    if (wantRid) {
      const rid = fold(e.resource_id || "");
      const shortRid = rid.includes("/") ? rid.split("/").pop() : rid;
      if (rid === wantRid || shortRid === wantRid) score += 150;
      else if (rid.includes(wantRid)) score += 90;
      else continue;
    }
    if (wantLabel) {
      const lab = fold(e.label || "");
      const val = fold(e.value || "");
      const desc = fold(e.content_desc || "");
      if (lab === wantLabel || val === wantLabel || desc === wantLabel) score += 120;
      else if (lab.includes(wantLabel) || val.includes(wantLabel) || desc.includes(wantLabel)) score += 65;
      else continue;
    }
    if (wantRole) {
      const er = fold(e.role || "").replace(/^ax/, "");
      const wr = wantRole.replace(/^ax/, "");
      if (er === wr || (wr === "textfield" && er === "securetextfield")) score += 25;
      else if (!wantLabel && !wantRid) continue;
    }
    if (e.clickable) score += 12;
    if (e.enabled !== false) score += 8;
    scored.push({ e, score, pos });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score || a.pos - b.pos);
  return (scored[nth] || scored[0]).e;
}

async function dumpAndroidXml(serial) {
  // Fast single-command stream dump (Android 7+); fallback to /sdcard/window_dump.xml if /dev/tty unsupported
  let r = await runAdb(["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"], { timeoutMs: 8_000 });
  if (r.ok && String(r.stdout || "").includes("<hierarchy")) {
    const s = String(r.stdout);
    const start = s.indexOf("<hierarchy");
    const end = s.lastIndexOf("</hierarchy>");
    return { ok: true, xml: end > start ? s.slice(start, end + 12) : s.slice(start) };
  }
  const d2 = await runAdb(["-s", serial, "shell", "uiautomator dump /sdcard/river_cua_dump.xml && cat /sdcard/river_cua_dump.xml && rm -f /sdcard/river_cua_dump.xml"], { timeoutMs: 10_000 });
  if (d2.ok && String(d2.stdout || "").includes("<hierarchy")) {
    const s = String(d2.stdout);
    const start = s.indexOf("<hierarchy");
    const end = s.lastIndexOf("</hierarchy>");
    return { ok: true, xml: end > start ? s.slice(start, end + 12) : s.slice(start) };
  }
  return { ok: false, error: d2.error || r.error || "uiautomator dump failed" };
}

async function captureAndroidPngBuffer(serial) {
  const r = await runAdb(["-s", serial, "exec-out", "screencap", "-p"], { encoding: "buffer", timeoutMs: 8_000, maxBuffer: 24 * 1024 * 1024 });
  if (!r.ok || !Buffer.isBuffer(r.stdout) || r.stdout.length < 100) {
    return { ok: false, error: r.error || "adb screencap returned empty image" };
  }
  return { ok: true, buf: r.stdout };
}

async function ocrAndroidScreen(serial, { roi = null, group_blocks = false, accurate = true, languages = ["vi-VN", "en-US"], query = "" } = {}) {
  const cap = await captureAndroidPngBuffer(serial);
  if (!cap.ok) return cap;
  const tmpPng = join(tmpdir(), `river-adb-${serial.replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now()}.png`);
  try {
    writeFileSync(tmpPng, cap.buf);
    if (!(await coreV2Ready())) return { ok: false, error: "river-core-v2 unavailable for local Vision OCR on Android screencap" };
    const o = await v2FileOcr({ path: tmpPng, roi, groupBlocks: !!group_blocks, accurate, languages, query });
    if (!o?.ok) return o || { ok: false, error: "file_ocr failed" };
    const elements = (o.items || []).map((it, idx) => ({
      i: it.i ?? idx,
      role: "AXOCRText",
      label: String(it.text || ""),
      value: String(it.text || ""),
      frame: it.frame || null,
      cx: it.cx,
      cy: it.cy,
      rx: it.rx,
      ry: it.ry,
      conf: it.conf,
      clickable: true,
      enabled: true,
    }));
    const texts = (o.texts || []).filter(Boolean);
    const size = Array.isArray(o.image_size) ? { w: o.image_size[0], h: o.image_size[1] } : await getScreenSize(serial);
    deviceSnapshots.set(serial, { elements, texts, blocks: o.blocks || null, size, at: Date.now(), via: "android_ocr" });
    return {
      ok: true,
      backend: "android_adb",
      via: "android_screencap + vision_ocr",
      serial,
      app: `android:${serial}`,
      elements,
      texts: texts.slice(0, 140),
      ...(group_blocks ? { blocks: o.blocks || [], block_count: o.block_count || 0 } : {}),
      total: elements.length,
      screen: size,
      ocr_ms: o.ocr_ms,
      ...(o.roi ? { roi: o.roi } : {}),
      front_unchanged: true,
      cursor_moved: false,
    };
  } finally {
    try { unlinkSync(tmpPng); } catch {}
  }
}

export async function androidObserve({ app = "android", query = "", max_elements = 300, image = false, ocr = false, accurate = true, roi = null, group_blocks = false, languages } = {}, looksDir = null) {
  const t0 = Date.now();
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const { serial } = res;

  if (image) {
    const cap = await captureAndroidPngBuffer(serial);
    if (!cap.ok) return { ok: false, backend: "android_adb", serial, error: cap.error, ms: Date.now() - t0 };
    const id = `adb_${Date.now().toString(36)}`;
    let savedPath = null;
    if (looksDir) {
      try {
        mkdirSync(looksDir, { recursive: true });
        savedPath = join(looksDir, `${id}.png`);
        writeFileSync(savedPath, cap.buf);
      } catch {}
    }
    return {
      ok: true,
      backend: "android_adb",
      via: "adb screencap (0% Mac screen touch)",
      app: `android:${serial}`,
      serial,
      look_id: id,
      ...(savedPath ? { path: savedPath } : {}),
      image_base64: cap.buf.toString("base64"),
      image_mime: "image/png",
      image_bytes: cap.buf.length,
      ms: Date.now() - t0,
      front_unchanged: true,
      cursor_moved: false,
    };
  }

  if (ocr) {
    const o = await ocrAndroidScreen(serial, { roi, group_blocks, accurate, languages, query });
    return { ...o, ms: Date.now() - t0 };
  }

  const size = await getScreenSize(serial);
  const dumped = await dumpAndroidXml(serial);
  if (dumped.ok) {
    const parsed = parseUiAutomatorXml(dumped.xml, { screenW: size.w, screenH: size.h, roi, query, maxElements: Number(max_elements) || 300 });
    if (parsed.elements.length > 2 || parsed.texts.length > 0) {
      deviceSnapshots.set(serial, { elements: parsed.elements, texts: parsed.texts, size: parsed.screen, at: Date.now(), via: "uiautomator" });
      return {
        ok: true,
        backend: "android_adb",
        via: "uiautomator_xml (0% Mac touch)",
        app: `android:${serial}`,
        serial,
        elements: parsed.elements.slice(0, 140),
        texts: parsed.texts.slice(0, 140),
        total: parsed.elements.length,
        screen: parsed.screen,
        ...(Array.isArray(roi) && roi.length === 4 ? { roi } : {}),
        ms: Date.now() - t0,
        front_unchanged: true,
        cursor_moved: false,
      };
    }
  }
  // Automatic opaque fallback (Flutter / Unity / Canvas Android apps with sparse UIAutomator XML)
  const o = await ocrAndroidScreen(serial, { roi, group_blocks, accurate, languages, query });
  return { ...o, ms: Date.now() - t0 };
}

export async function androidClick({ app = "android", element_index, resource_id, label, name, text, role, nth, x, y, rx, ry, hold_ms = 0, observe_after = false } = {}, { gate = async () => null } = {}) {
  const t0 = Date.now();
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const { serial } = res;
  const size = await getScreenSize(serial);

  let targetX = null, targetY = null, hit = null;
  const hasSemantic = !!(resource_id || label || name || text || role);
  const hasIdx = element_index !== undefined && element_index !== null;
  if (hasIdx || hasSemantic) {
    let snap = deviceSnapshots.get(serial);
    if (!snap || Date.now() - snap.at > 60_000) {
      await androidObserve({ app: `android:${serial}` });
      snap = deviceSnapshots.get(serial);
    }
    hit = findAndroidElement(snap?.elements || [], { element_index, resource_id, label: label ?? name ?? text, role, nth });
    if (!hit && hasSemantic) {
      await androidObserve({ app: `android:${serial}` });
      snap = deviceSnapshots.get(serial);
      hit = findAndroidElement(snap?.elements || [], { resource_id, label: label ?? name ?? text, role, nth });
    }
    if (!hit) return { ok: false, backend: "android_adb", serial, error: `Android element not found: ${JSON.stringify({ element_index, resource_id, label: label ?? name ?? text, role })}`, ms: Date.now() - t0 };
    targetX = hit.cx;
    targetY = hit.cy;
  } else if (rx !== undefined && ry !== undefined && rx !== null && ry !== null) {
    targetX = Math.round(Math.max(0, Math.min(1, Number(rx))) * size.w);
    targetY = Math.round(Math.max(0, Math.min(1, Number(ry))) * size.h);
  } else if (x !== undefined && y !== undefined) {
    targetX = Math.round(Number(x));
    targetY = Math.round(Number(y));
  } else {
    return { ok: false, backend: "android_adb", serial, error: "click requires resource_id, label, element_index, rx/ry, or x/y" };
  }

  const g = await gate({
    tool: "ui_click", op: "click",
    label: hit?.label || label || resource_id || "",
    role: hit?.role || "", subrole: hit?.subrole || "",
    app: `android:${serial}`, bundle: `android:${serial}`,
  });
  if (g) return { ...g, backend: "android_adb", serial };

  const hold = Math.max(0, Math.min(5_000, Number(hold_ms) || 0));
  const cmd = hold >= 150
    ? ["-s", serial, "shell", "input", "swipe", String(targetX), String(targetY), String(targetX), String(targetY), String(hold)]
    : ["-s", serial, "shell", "input", "tap", String(targetX), String(targetY)];
  const r = await runAdb(cmd, { timeoutMs: Math.max(5_000, hold + 3_000) });
  if (!r.ok) return { ok: false, backend: "android_adb", serial, error: r.error, ms: Date.now() - t0 };
  const out = {
    ok: true,
    backend: "android_adb",
    via: hold >= 150 ? "adb input long-press" : "adb input tap",
    app: `android:${serial}`,
    serial,
    clicked_at: { x: targetX, y: targetY },
    ...(hit ? { clicked: hit.i, label: hit.label, resource_id: hit.resource_id } : {}),
    ...(hold >= 150 ? { hold_ms: hold } : {}),
    ms: Date.now() - t0,
    front_unchanged: true,
    cursor_moved: false,
  };
  if (observe_after) {
    await sleep(180);
    const obs = await androidObserve({ app: `android:${serial}` });
    if (obs.ok) out.observe = { elements: obs.elements, texts: obs.texts, total: obs.total };
  }
  return out;
}

function escapeAdbInputText(s) {
  return String(s || "")
    .replace(/ /g, "%s")
    .replace(/([\\"'`$&|;<>()[\]{}*?!#~])/g, "\\$1");
}

export async function androidType({ app = "android", text = "", element_index, resource_id, label, name, role, press_enter = false, replace = false, observe_after = false } = {}, { gate = async () => null } = {}) {
  const t0 = Date.now();
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const { serial } = res;
  const txt = String(text ?? "");

  // Resolve target field and enforce hard password="true" secret-field block!
  let hit = null;
  if (element_index !== undefined || resource_id || label || name || role) {
    const clk = await androidClick({ app: `android:${serial}`, element_index, resource_id, label, name, role }, { gate });
    if (!clk.ok) return clk;
    const snap = deviceSnapshots.get(serial);
    hit = snap?.elements?.find((e) => e.i === clk.clicked) || null;
  } else {
    const snap = deviceSnapshots.get(serial);
    hit = snap?.elements?.find((e) => e.focused) || null;
  }
  if (hit?.password || hit?.role === "AXSecureTextField") {
    return {
      ok: false, blocked: true, secret_field: true, backend: "android_adb", serial,
      error: "Blocked: target Android field has password=\"true\" (AXSecureTextField). Agents never type secrets/passwords.",
    };
  }
  const g = (txt ? await gate({ tool: "ui_type", op: "type", role: hit?.role || "AXTextField", subrole: hit?.subrole || "", app: `android:${serial}`, bundle: `android:${serial}` }) : null)
    || (press_enter ? await gate({ tool: "ui_type", op: "key", keys: ["return"], app: `android:${serial}`, bundle: `android:${serial}` }) : null);
  if (g) return { ...g, backend: "android_adb", serial };

  if (replace) {
    await runAdb(["-s", serial, "shell", "input", "keycombination", "113", "29"], { timeoutMs: 3_000 }).catch(() => {});
    await runAdb(["-s", serial, "shell", "input", "keyevent", "67"], { timeoutMs: 3_000 }).catch(() => {});
  }

  let via = "adb input text";
  if (txt) {
    const isAscii = /^[\x20-\x7E]+$/.test(txt);
    if (isAscii) {
      const r = await runAdb(["-s", serial, "shell", "input", "text", escapeAdbInputText(txt)], { timeoutMs: 8_000 });
      if (!r.ok) return { ok: false, backend: "android_adb", serial, error: r.error, ms: Date.now() - t0 };
    } else {
      // Full UTF-8 Vietnamese support: try ADBKeyboard broadcast first, then Android 10+ clipboard paste fallback!
      const b64 = Buffer.from(txt, "utf8").toString("base64");
      const br = await runAdb(["-s", serial, "shell", "am", "broadcast", "-a", "ADB_INPUT_B64", "--es", "msg", b64], { timeoutMs: 6_000 });
      if (br.ok && /result=-1|Broadcast completed/i.test(String(br.stdout || ""))) {
        via = "adb ADB_INPUT_B64 (UTF-8)";
      } else {
        const cb = await runAdb(["-s", serial, "shell", "cmd", "clipboard", "set", "text", txt], { timeoutMs: 5_000 });
        if (cb.ok) {
          await runAdb(["-s", serial, "shell", "input", "keyevent", "279"], { timeoutMs: 4_000 });
          via = "adb clipboard paste (UTF-8)";
        } else {
          // Last fallback: ASCII-folded input text if device has neither ADBKeyboard nor cmd clipboard
          const r = await runAdb(["-s", serial, "shell", "input", "text", escapeAdbInputText(txt)], { timeoutMs: 8_000 });
          if (!r.ok) return { ok: false, backend: "android_adb", serial, error: `UTF-8 typing failed (${r.error}); install ADBKeyboard for full Unicode input`, ms: Date.now() - t0 };
        }
      }
    }
  }
  if (press_enter) {
    await runAdb(["-s", serial, "shell", "input", "keyevent", "66"], { timeoutMs: 4_000 });
  }
  const out = {
    ok: true, backend: "android_adb", via, app: `android:${serial}`, serial, typed: txt.length,
    ms: Date.now() - t0, front_unchanged: true, cursor_moved: false,
  };
  if (observe_after) {
    await sleep(200);
    const obs = await androidObserve({ app: `android:${serial}` });
    if (obs.ok) out.observe = { elements: obs.elements, texts: obs.texts, total: obs.total };
  }
  return out;
}

export async function androidKey({ app = "android", keys = [], times = 1, observe_after = false } = {}, { gate = async () => null } = {}) {
  const t0 = Date.now();
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const { serial } = res;
  const list = (Array.isArray(keys) ? keys : String(keys || "").split("+")).map((k) => fold(k)).filter(Boolean);
  if (!list.length) return { ok: false, backend: "android_adb", serial, error: "keys required" };

  const g = await gate({ tool: "ui_key", op: "key", keys: list, app: `android:${serial}`, bundle: `android:${serial}` });
  if (g) return { ...g, backend: "android_adb", serial };

  const main = list[list.length - 1];
  const code = /^\d+$/.test(main) ? Number(main) : ANDROID_KEYCODES[main];
  if (!code) return { ok: false, backend: "android_adb", serial, error: `unsupported Android key: ${main}` };

  const n = Math.max(1, Math.min(20, Number(times) || 1));
  for (let i = 0; i < n; i++) {
    const r = await runAdb(["-s", serial, "shell", "input", "keyevent", String(code)], { timeoutMs: 5_000 });
    if (!r.ok) return { ok: false, backend: "android_adb", serial, error: r.error, ms: Date.now() - t0 };
  }
  const out = { ok: true, backend: "android_adb", via: "adb input keyevent", app: `android:${serial}`, serial, pressed: main, keycode: code, times: n, ms: Date.now() - t0, front_unchanged: true, cursor_moved: false };
  if (observe_after) {
    await sleep(160);
    const obs = await androidObserve({ app: `android:${serial}` });
    if (obs.ok) out.observe = { elements: obs.elements, texts: obs.texts, total: obs.total };
  }
  return out;
}

export async function androidScroll({ app = "android", direction = "down", amount = 6, pixels = null, duration_ms = 260, rx = 0.5, ry = null, observe_after = false } = {}) {
  const t0 = Date.now();
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const { serial } = res;
  const { w, h } = await getScreenSize(serial);
  const dir = fold(direction || "down");
  const dur = Math.max(80, Math.min(1200, Number(duration_ms) || 260));
  const spanY = pixels ? Math.max(120, Math.min(Math.round(h * 0.72), Math.abs(Number(pixels)))) : Math.round(h * Math.max(0.25, Math.min(0.68, (Number(amount) || 6) * 0.075)));
  const spanX = pixels ? Math.max(120, Math.min(Math.round(w * 0.75), Math.abs(Number(pixels)))) : Math.round(w * 0.55);
  const cx = Math.round(w * Math.max(0.1, Math.min(0.9, Number(rx) || 0.5)));
  const cy = Math.round(h * Math.max(0.2, Math.min(0.8, Number(ry ?? 0.55))));

  let x1 = cx, y1 = cy, x2 = cx, y2 = cy;
  if (dir === "down") { y1 = Math.min(h - 80, Math.round(cy + spanY / 2)); y2 = Math.max(120, Math.round(cy - spanY / 2)); }
  else if (dir === "up") { y1 = Math.max(120, Math.round(cy - spanY / 2)); y2 = Math.min(h - 80, Math.round(cy + spanY / 2)); }
  else if (dir === "right") { x1 = Math.min(w - 40, Math.round(cx + spanX / 2)); x2 = Math.max(40, Math.round(cx - spanX / 2)); }
  else if (dir === "left") { x1 = Math.max(40, Math.round(cx - spanX / 2)); x2 = Math.min(w - 40, Math.round(cx + spanX / 2)); }
  else return { ok: false, backend: "android_adb", serial, error: `unsupported scroll direction: ${direction}` };

  const r = await runAdb(["-s", serial, "shell", "input", "swipe", String(x1), String(y1), String(x2), String(y2), String(dur)], { timeoutMs: Math.max(5_000, dur + 3_000) });
  if (!r.ok) return { ok: false, backend: "android_adb", serial, error: r.error, ms: Date.now() - t0 };
  const out = {
    ok: true, backend: "android_adb", via: "adb input swipe", app: `android:${serial}`, serial,
    scrolled: `${dir} ${spanY}px`, swipe: [x1, y1, x2, y2, dur], ms: Date.now() - t0, front_unchanged: true, cursor_moved: false,
  };
  if (observe_after) {
    await sleep(220);
    const obs = await androidObserve({ app: `android:${serial}` });
    if (obs.ok) out.observe = { elements: obs.elements, texts: obs.texts, total: obs.total };
  }
  return out;
}

export async function androidDrag({ app = "android", from, to, rx1, ry1, rx2, ry2, duration_ms = 320 } = {}, { gate = async () => null } = {}) {
  const t0 = Date.now();
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const { serial } = res;
  const { w, h } = await getScreenSize(serial);
  const x1 = Array.isArray(from) ? Math.round(Number(from[0])) : Math.round(Number(rx1) * w);
  const y1 = Array.isArray(from) ? Math.round(Number(from[1])) : Math.round(Number(ry1) * h);
  const x2 = Array.isArray(to) ? Math.round(Number(to[0])) : Math.round(Number(rx2) * w);
  const y2 = Array.isArray(to) ? Math.round(Number(to[1])) : Math.round(Number(ry2) * h);
  if (![x1, y1, x2, y2].every(Number.isFinite)) return { ok: false, backend: "android_adb", serial, error: "drag requires from/to or rx1/ry1/rx2/ry2" };
  const g = await gate({ tool: "ui_drag", op: "drag", app: `android:${serial}`, bundle: `android:${serial}` });
  if (g) return { ...g, backend: "android_adb", serial };
  const dur = Math.max(80, Math.min(2500, Number(duration_ms) || 320));
  const r = await runAdb(["-s", serial, "shell", "input", "swipe", String(x1), String(y1), String(x2), String(y2), String(dur)], { timeoutMs: Math.max(5_000, dur + 3_000) });
  return r.ok
    ? { ok: true, backend: "android_adb", via: "adb input swipe drag", app: `android:${serial}`, serial, swipe: [x1, y1, x2, y2, dur], ms: Date.now() - t0, front_unchanged: true, cursor_moved: false }
    : { ok: false, backend: "android_adb", serial, error: r.error, ms: Date.now() - t0 };
}

export async function androidDeepLink({ app = "android", url, uri, package_name, observe_after = false } = {}, { gate = async () => null } = {}) {
  const t0 = Date.now();
  const targetUrl = String(url || uri || "").trim();
  if (!targetUrl) return { ok: false, backend: "android_adb", error: "url (or uri) is required for deep_link" };
  if (BLOCKED_DEEPLINK_SCHEMES.test(targetUrl)) {
    return { ok: false, blocked: true, backend: "android_adb", error: `Blocked sensitive Android URI scheme: ${targetUrl.split(":")[0]}:` };
  }
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const { serial } = res;
  const g = await gate({ tool: "ui_click", op: "deep_link", label: targetUrl.slice(0, 80), app: `android:${serial}`, bundle: `android:${serial}` });
  if (g) return { ...g, backend: "android_adb", serial };

  const args = ["-s", serial, "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", targetUrl];
  if (package_name) args.push(String(package_name));
  const r = await runAdb(args, { timeoutMs: 10_000 });
  if (!r.ok) return { ok: false, backend: "android_adb", serial, error: r.error, ms: Date.now() - t0 };
  const out = { ok: true, backend: "android_adb", via: "adb am start VIEW", app: `android:${serial}`, serial, url: targetUrl, ms: Date.now() - t0, front_unchanged: true, cursor_moved: false };
  if (observe_after) {
    await sleep(600);
    const obs = await androidObserve({ app: `android:${serial}` });
    if (obs.ok) out.observe = { elements: obs.elements, texts: obs.texts, total: obs.total };
  }
  return out;
}

export async function androidSteps({ app = "android", steps = [], observe_after = true, stop_on_error = true, delay_ms = 0 } = {}, { gate = async () => null } = {}) {
  const t0 = Date.now();
  if (!Array.isArray(steps) || !steps.length) return { ok: false, backend: "android_adb", error: "steps array required" };
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const targetApp = `android:${res.serial}`;
  const results = [];

  for (let idx = 0; idx < Math.min(steps.length, 40); idx++) {
    const raw = steps[idx] || {};
    let op = raw.action ? fold(raw.action) : null;
    let p = raw;
    if (!op) {
      for (const k of ["click", "type", "key", "scroll", "drag", "deep_link", "sleep", "wait", "observe", "wait_for"]) {
        if (raw[k] !== undefined) {
          op = k === "wait" ? "sleep" : k;
          const v = raw[k];
          if (k === "click") p = typeof v === "string" ? { label: v } : (typeof v === "number" ? { element_index: v } : { ...raw, ...(v && typeof v === "object" ? v : {}) });
          else if (k === "type") p = typeof v === "string" ? { text: v } : { ...raw, ...(v && typeof v === "object" ? v : {}) };
          else if (k === "key") p = (typeof v === "string" || Array.isArray(v)) ? { keys: v } : { ...raw, ...(v && typeof v === "object" ? v : {}) };
          else if (k === "deep_link") p = typeof v === "string" ? { url: v } : { ...raw, ...(v && typeof v === "object" ? v : {}) };
          else if (k === "sleep" || k === "wait") p = { ms: typeof v === "number" ? v : Number(v?.ms ?? 200) };
          else p = v && typeof v === "object" ? { ...raw, ...v } : raw;
          break;
        }
      }
    }
    let r = { ok: false, error: `unsupported Android step: ${op || JSON.stringify(raw).slice(0, 60)}` };
    if (op === "click") r = await androidClick({ ...p, app: targetApp, observe_after: false }, { gate });
    else if (op === "type") r = await androidType({ ...p, app: targetApp, observe_after: false }, { gate });
    else if (op === "key") r = await androidKey({ ...p, app: targetApp, observe_after: false }, { gate });
    else if (op === "scroll") r = await androidScroll({ ...p, app: targetApp, observe_after: false });
    else if (op === "drag") r = await androidDrag({ ...p, app: targetApp }, { gate });
    else if (op === "deep_link") r = await androidDeepLink({ ...p, app: targetApp, observe_after: false }, { gate });
    else if (op === "sleep") { const ms = Math.min(Math.max(0, Number(p.ms) || 150), 5_000); await sleep(ms); r = { ok: true, slept_ms: ms }; }
    else if (op === "observe") r = await androidObserve({ ...p, app: targetApp });
    else if (op === "wait_for") {
      const timeout = Math.min(Math.max(200, Number(p.timeout_ms) || 3_000), 15_000);
      const want = fold(p.text || p.label || "");
      const start = Date.now();
      let found = false;
      while (Date.now() - start <= timeout) {
        const obs = await androidObserve({ app: targetApp, ocr: !!p.ocr, roi: p.roi });
        if (obs.ok && fold((obs.texts || []).join("\n")).includes(want)) { found = true; break; }
        await sleep(220);
      }
      r = found ? { ok: true, waited_ms: Date.now() - start } : { ok: false, error: `wait_for timed out for "${p.text || p.label}"` };
    }
    if (r?.needs_owner || r?.blocked) return { ...r, step_index: idx, completed_steps: results };
    results.push({ step: idx, op, ok: !!r.ok, ...(r.ok ? {} : { error: r.error }) });
    if (!r.ok && stop_on_error) {
      return { ok: false, backend: "android_adb", app: targetApp, serial: res.serial, failed_step: idx, error: r.error, results, ms: Date.now() - t0 };
    }
    if (delay_ms > 0 && idx < steps.length - 1) await sleep(Math.min(Number(delay_ms), 1500));
  }
  const out = {
    ok: results.every((x) => x.ok), backend: "android_adb", app: targetApp, serial: res.serial,
    steps_completed: results.filter((x) => x.ok).length, steps_total: results.length, results, ms: Date.now() - t0,
    front_unchanged: true, cursor_moved: false,
  };
  if (observe_after) {
    await sleep(160);
    const obs = await androidObserve({ app: targetApp });
    if (obs.ok) out.observe = { elements: obs.elements, texts: obs.texts, total: obs.total };
  }
  return out;
}

export async function androidStream({
  app = "android",
  direction = "down",
  max_scrolls = 25,
  max_items = 100,
  amount = 6,
  scroll_pixels = null,
  pace_ms = 240,
  timeout_ms = 60_000,
  roi = null,
  ocr = false,
  group_blocks = true,
  languages,
  stop_on_text = null,
  stop_on_regex = null,
  item_pattern = null,
  match = null,
} = {}) {
  const t0 = Date.now();
  const res = await resolveSerial(app);
  if (!res.ok) return { ...res, backend: "android_adb", ms: Date.now() - t0 };
  const targetApp = `android:${res.serial}`;

  const scrollLimit = Math.max(0, Math.min(250, Number(max_scrolls) ?? 25));
  const itemLimit = Math.max(1, Math.min(3000, Number(max_items) || 100));
  const pace = Math.max(80, Math.min(3000, Number(pace_ms) || 240));
  const hardTimeout = Math.max(2000, Math.min(300_000, Number(timeout_ms) || 60_000));
  const stopTexts = (Array.isArray(stop_on_text) ? stop_on_text : (stop_on_text ? [stop_on_text] : [])).map((s) => fold(s)).filter(Boolean);
  let stopRe = null;
  if (stop_on_regex) { try { stopRe = new RegExp(String(stop_on_regex), "i"); } catch {} }
  let patRe = null;
  if (item_pattern) { try { patRe = new RegExp(String(item_pattern), "i"); } catch {} }

  const seen = new Map();
  const matched = [];
  let scrollsDone = 0;
  let staleScrolls = 0;
  let lastFrameSig = "";
  let stoppedReason = "max_scrolls";
  let matchedStopText = null;
  let captchaDetected = false;
  let via = ocr ? "android_ocr" : "uiautomator_xml";

  for (let step = 0; step <= scrollLimit; step++) {
    if (Date.now() - t0 >= hardTimeout) { stoppedReason = "timeout"; break; }
    const obs = await androidObserve({ app: targetApp, roi, ocr, group_blocks, languages });
    if (!obs.ok) {
      if (step === 0) return { ...obs, ms: Date.now() - t0 };
      break;
    }
    via = obs.via || via;
    const rawList = (obs.blocks?.length ? obs.blocks : (obs.texts || []).map((t, i) => ({ i, text: t })));
    const allText = rawList.map((x) => x.text || "").join(" ");
    if (ANDROID_CAPTCHA_RE.test(allText)) {
      captchaDetected = true;
      stoppedReason = "captcha_or_gate";
      break;
    }

    const frameSig = createHash("sha1").update(fold(allText)).digest("hex").slice(0, 16);
    let newCount = 0;
    for (const entry of rawList) {
      const txt = norm(entry.text || "");
      if (txt.length < 3) continue;
      if (patRe && !patRe.test(txt)) continue;
      const fl = fold(txt);
      if (stopTexts.some((st) => fl.includes(st)) || (stopRe && stopRe.test(txt))) {
        stoppedReason = "stop_condition";
        matchedStopText = txt.slice(0, 140);
      }
      const idHash = createHash("sha1").update(fl).digest("hex").slice(0, 12);
      if (!seen.has(idHash)) {
        const rec = {
          id_hash: idHash,
          anchor: txt.slice(0, 48),
          title: txt.slice(0, 160),
          full_text: txt.slice(0, 600),
          seen_at_scroll: scrollsDone,
          ...(entry.frame ? { frame: entry.frame, rx: entry.rx, ry: entry.ry } : {}),
        };
        seen.set(idHash, rec);
        newCount++;
        if (!match || (typeof match === "string" && fl.includes(fold(match))) || (Array.isArray(match) && match.some((k) => fl.includes(fold(k))))) {
          matched.push(rec);
        }
        if (seen.size >= itemLimit) { stoppedReason = "max_items"; break; }
      }
      if (stoppedReason === "stop_condition") break;
    }
    if (stoppedReason === "max_items" || stoppedReason === "stop_condition") break;

    if (step > 0 && newCount === 0 && frameSig === lastFrameSig) {
      staleScrolls++;
      if (staleScrolls >= 3) { stoppedReason = "end_of_feed"; break; }
    } else {
      staleScrolls = 0;
    }
    lastFrameSig = frameSig;
    if (step === scrollLimit) break;

    const sr = await androidScroll({ app: targetApp, direction, amount, pixels: scroll_pixels });
    if (!sr.ok) { stoppedReason = "scroll_error"; break; }
    scrollsDone++;
    await sleep(pace);
  }

  const totalMs = Date.now() - t0;
  return {
    ok: !captchaDetected && stoppedReason !== "scroll_error",
    engine: "river-cua-android-stream",
    backend: "android_adb",
    surface: via,
    app: targetApp,
    serial: res.serial,
    stopped_reason: stoppedReason,
    ...(matchedStopText ? { matched_stop_text: matchedStopText } : {}),
    captcha_detected: captchaDetected,
    ...(captchaDetected ? { needs_owner: true, error: "CAPTCHA or anti-bot verification detected on Android — stopped safely." } : {}),
    scrolls: scrollsDone,
    unique_items: seen.size,
    matched_count: matched.length,
    ms: totalMs,
    avg_step_ms: scrollsDone > 0 ? Math.round(totalMs / (scrollsDone + 1)) : totalMs,
    items: [...seen.values()].slice(0, 200),
    matched: matched.slice(0, 80),
    front_unchanged: true,
    cursor_moved: false,
  };
}
