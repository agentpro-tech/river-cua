// Machine & environment metadata loader (data-driven via MAC.md).
// Reloads automatically on modification; preserves last valid snapshot on parse errors.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import YAML from "yaml";
import { dataFile, fill } from "./context.js";

export const macFile = () => dataFile("MAC.md");
const foldW = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/\s+/g, " ").trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const list = (v, w, bad) => (v == null ? [] : Array.isArray(v) ? v.map((x) => String(x)) : bad(`${w} must be a list`));
const re = (s, w, bad) => { try { return new RegExp(String(s), "i"); } catch (e) { return bad(`${w}: ${e.message}`); } };
export const wordsRe = (words) => (words.length ? new RegExp(`\\b(${words.map((w) => esc(foldW(w))).join("|")})\\b`, "i") : /(?!)/);

export function parseMac(text, file = "MAC.md") {
  const bad = (m) => { throw new Error(`${file}: ${m}`); };
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
  if (!m) bad("missing YAML frontmatter");
  const fm = YAML.parse(m[1]) || {};
  const home = (p) => String(p || "").replace(/^~(?=\/|$)/, homedir());
  const d = fm.drivers || {}, b = fm.browser || {}, w = fm.web || {}, mu = fm.music || {}, s = fm.self || {};
  if (!b.name || !b.bundle) bad("browser requires name and bundle");
  const aliases = {};
  for (const [k, v] of Object.entries(fm.app_aliases || {})) aliases[foldW(k)] = String(v);
  const displays = list(fm.displays, "displays", bad).length ? fm.displays.map((x, i) => {
    if (!x?.name || !x.said || !x.match) bad(`displays[${i}] requires name, said, match`);
    return { name: String(x.name), said: re(x.said, `displays[${i}].said`, bad), match: re(x.match, `displays[${i}].match`, bad) };
  }) : [];
  for (const k of ["search", "video_search"]) if (w[k] && !/^https:\/\/.*\{q\}/.test(String(w[k]))) bad(`web.${k} must use https:// and include {q}`);
  const terminals = {};
  for (const [k, v] of Object.entries(fm.terminals || {})) terminals[String(k)] = String(v);
  return {
    drivers: { cuaDriver: home(d.cua_driver || bad("missing drivers.cua_driver")), cuaApp: home(d.cua_app || bad("missing drivers.cua_app")) },
    browser: { name: String(b.name), short: String(b.short || b.name), bundle: String(b.bundle),
      bundles: list(b.bundles, "browser.bundles", bad).length ? list(b.bundles) : [String(b.bundle)], words: list(b.words, "browser.words", bad).map(foldW) },
    self: { bundles: list(s.bundles, "self.bundles", bad), names: list(s.names, "self.names", bad).map(fill), misheard: list(s.misheard, "self.misheard", bad) },
    terminals,
    aliases,
    displays,
    web: { search: w.search ? String(w.search) : null, videoSearch: w.video_search ? String(w.video_search) : null,
      searchWords: list(w.search_words, "web.search_words", bad), videoWords: list(w.video_words, "web.video_words", bad),
      pageWords: list(w.page_words, "web.page_words", bad).map(foldW), vendorWords: list(w.vendor_words, "web.vendor_words", bad).map(foldW) },
    music: { words: list(mu.words, "music.words", bad).map(foldW), apps: list(mu.apps, "music.apps", bad), listWords: list(mu.list_words, "music.list_words", bad) },
    examples: { several: String(fm.examples?.several || "") },
  };
}

let cache = null;
export function macData() {
  const f = macFile();
  let mt = 0; try { mt = statSync(f).mtimeMs; } catch {}
  if (!cache || cache.f !== f || cache.mt !== mt) {
    try { cache = { f, mt, d: parseMac(readFileSync(f, "utf8"), f) }; }
    catch (err) { if (!cache || cache.f !== f) throw err; console.warn(`[mac] ${err.message}: keeping previous config`); cache.mt = mt; }
  }
  return cache.d;
}

export const isBrowserBundle = (bundle) => macData().browser.bundles.includes(String(bundle || ""));
export const isBrowserName = (name) => new RegExp(`^${esc(macData().browser.name)}$`, "i").test(String(name || ""));
export const cuaAppName = () => macData().drivers.cuaApp.split("/").pop().replace(/\.app$/, "");
export const isSelfName = (name) => { const n = String(name || "").toLowerCase(); return !!n && [...macData().self.names, cuaAppName().replace(/([a-z])([A-Z])/g, "$1 $2"), cuaAppName()].some((x) => x && n.includes(x.toLowerCase())); };
export const searchHost = () => { try { return new URL(macData().web.search.replace("{q}", "x")).hostname.replace(/^www\./, ""); } catch { return null; } };
export const isSelfBundle = (bundle) => macData().self.bundles.some((x) => x.toLowerCase() === String(bundle || "").toLowerCase());
export const displayFor = (said) => macData().displays.find((x) => x.said.test(foldW(said))) || null;
export const searchUrl = (kind, q) => { const t = kind === "video" ? macData().web.videoSearch : macData().web.search; return t ? t.replace("{q}", encodeURIComponent(q)) : null; };
export const altRe = (words) => words.map(esc).join("|");
