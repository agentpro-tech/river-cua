export const foldName = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toLowerCase()
  .replace(/\.app$/, "").replace(/[^a-z0-9]+/g, " ").trim();
export function soundKey(s) {
  let t = foldName(s).replace(/\s+/g, "");
  if (!t) return "";
  t = t.replace(/ph/g, "f").replace(/gh/g, "g").replace(/ck/g, "k").replace(/qu/g, "kv").replace(/q/g, "k").replace(/x/g, "ks")
    .replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/z/g, "s").replace(/w/g, "v").replace(/y/g, "i")
    .replace(/([bdfgjklmnprstv])h/g, "$1").replace(/([a-z])\1+/g, "$1");
  t = t.replace(/[aeiou]+/g, "a");
  if (t.length > 2) t = t.replace(/a$/, "");
  return t;
}
export function lev(a, b) {
  const m = a.length, n = b.length; if (!m || !n) return m || n;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[n];
}
const LETTER = { a: "ay", b: "bi", c: "xi", d: "di", e: "i", f: "ep", g: "gi", h: "et", i: "ai", j: "giay", k: "cay", l: "eo", m: "em", n: "en", o: "ou",
  p: "pi", q: "kiu", r: "a", s: "et", t: "ti", u: "iu", v: "vi", w: "dap liu", x: "it", y: "oai", z: "di" };
export const spellOut = (name) => String(name || "").replace(/[A-Z]{2,}/g, (m) => ` ${[...m.toLowerCase()].map((c) => LETTER[c] || c).join(" ")} `);
export function matchApp(spoken, apps = [], { min = 0.8, margin = 0.15 } = {}) {
  const q = foldName(spoken);
  if (!q) return null;
  const qs = q.replace(/\s+/g, "");
  const list = apps.filter((a) => a?.name).sort((x, y) => (y.active ? 1 : 0) - (x.active ? 1 : 0));
  const named = list.flatMap((a) => { const f = foldName(a.name), sp = foldName(spellOut(a.name)); return sp !== f ? [{ a, f }, { a, f: sp }] : [{ a, f }]; });
  const hit = named.find((x) => x.f === q) || named.find((x) => x.f.replace(/\s+/g, "") === qs)
    || named.filter((x) => x.f.startsWith(q)).sort((x, y) => x.f.length - y.f.length)[0]
    || (q.length >= 3 ? named.filter((x) => x.f.includes(q)).sort((x, y) => x.f.length - y.f.length)[0] : null);
  if (hit) return { app: hit.a, how: "name", score: 1 };
  const k = soundKey(q);
  if (k.length < 2) return null;
  const best = new Map();
  for (const x of named) {
    const kk = soundKey(x.f), sc = kk ? 1 - lev(k, kk) / Math.max(k.length, kk.length) : 0, key = foldName(x.a.name);
    if (!best.has(key) || best.get(key).s < sc) best.set(key, { a: best.get(key)?.a || x.a, s: sc });
  }
  const [b, c] = [...best.values()].sort((x, y) => y.s - x.s);
  if (!b || b.s < min || (c && b.s - c.s < margin)) return null;
  return { app: b.a, how: "sound", score: +b.s.toFixed(2) };
}
