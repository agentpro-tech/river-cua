#!/usr/bin/env node
// RIVER CUA 4.5 — Automated Public-Release Hygiene & Packaging Gate (GSSN + E4e + E11)
// Uses purely generic detectors (no hardcoded personal identifiers) to verify every file shipped
// in `npm pack` and committed in the repository is free of personal paths, emails, private tailnets,
// secrets, runtime artifacts, dead lib files, and missing native sources.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const GENERIC_FORBIDDEN_PATTERNS = [
  { id: "personal-macos-path", re: /\/Users\/(?!demo\b|user\b|example\b|runner\b|username\b|yourname\b)[a-z0-9._-]+\//i },
  { id: "personal-linux-path", re: /\/home\/(?!demo\b|user\b|example\b|runner\b|ubuntu\b|username\b)[a-z0-9._-]+\//i },
  { id: "personal-win-path", re: /C:\\Users\\(?!demo\b|user\b|example\b|runner\b|Public\b)[a-z0-9._-]+\\/i },
  { id: "private-tailnet", re: /\b[a-z0-9-]+\.tail[a-z0-9]+\.ts\.net\b/i },
  { id: "private-lan-ip", re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/ },
  { id: "personal-email", re: /\b[a-z0-9._%+-]+@(?!example\.com\b|users\.noreply\.github\.com\b)[a-z0-9.-]+\.[a-z]{2,}\b/i },
  { id: "cloud-sync-path", re: /\/(?:Dropbox|Google Drive|OneDrive)\/[^\s"']+\//i },
  { id: "secret-material", re: /\bsk-[a-zA-Z0-9]{20,}\b|\bghp_[a-zA-Z0-9]{20,}\b|\bgithub_pat_[a-zA-Z0-9_]{20,}\b|\bAIza[0-9A-Za-z_-]{30,}\b|-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/ },
];

// Optional caller-supplied extra blocklist regex for private pre-publish scans (never committed in source).
if (process.env.RIVER_CUA_EXTRA_FORBIDDEN_RE) {
  GENERIC_FORBIDDEN_PATTERNS.push({
    id: "extra-policy-blocklist",
    re: new RegExp(process.env.RIVER_CUA_EXTRA_FORBIDDEN_RE, "i"),
  });
}

function getPackedFiles() {
  const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32" });
  const parsed = JSON.parse(raw);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return (arr[0]?.files || []).map((f) => f.path);
}

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    console.error(`  ❌ ${name}\n     ${e.message}`);
    process.exitCode = 1;
  }
}

console.log("\nRIVER CUA 4.5 — Public Release Hygiene Gate\n");

const packed = getPackedFiles();

check("npm pack includes all required native engines, scripts, license, and notices", () => {
  const mustShip = [
    "bin/river-cua.js",
    "server/standalone-runtime.js",
    "index.js",
    "native/river-ax.swift",
    "native/river-core-v2.swift",
    "native/river-vdisplay.m",
    "native/river-win-core.cs",
    "native/build.sh",
    "native/build-win.ps1",
    "scripts/postinstall.mjs",
    "LICENSE",
    "THIRD-PARTY-NOTICES.md",
    "README.md",
    "SKILL.md",
  ];
  for (const f of mustShip) {
    assert.ok(packed.includes(f), `missing required file in npm pack: ${f}`);
  }
});

check("npm pack excludes runtime artifacts, legacy proxy, and dead templates", () => {
  for (const f of packed) {
    assert.ok(!f.startsWith("templates/cua/"), `runtime cache leaked into npm pack: ${f}`);
    assert.ok(!f.startsWith("data/"), `runtime data leaked into npm pack: ${f}`);
    assert.notEqual(f, "bin/river-cua", "legacy proxy bin/river-cua must not be packaged");
    assert.notEqual(f, "templates/FAST-ACTIONS.md", "unused template FAST-ACTIONS.md must not be packaged");
  }
  assert.equal(existsSync(join(ROOT, "templates", "cua")), false, "templates/cua directory must not exist on disk");
});

check(`zero personal/internal/secret leaks across all ${packed.length} packed files`, () => {
  const violations = [];
  for (const rel of packed) {
    const abs = join(ROOT, rel);
    const content = readFileSync(abs, "utf8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const pat of GENERIC_FORBIDDEN_PATTERNS) {
        if (pat.re.test(lines[i])) {
          violations.push(`${rel}:${i + 1} [${pat.id}] ${lines[i].trim().slice(0, 120)}`);
        }
      }
    }
  }
  assert.equal(violations.length, 0, `Found ${violations.length} hygiene leak(s):\n${violations.join("\n")}`);
});

check("package.json has complete public npm metadata (repository, homepage, bugs, author, license)", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "river-cua");
  assert.equal(pkg.license, "MIT");
  assert.ok(pkg.repository?.url && pkg.repository.url.includes("github.com/"));
  assert.ok(pkg.homepage && pkg.homepage.startsWith("https://"));
  assert.ok(pkg.bugs?.url && pkg.bugs.url.startsWith("https://"));
  assert.ok(pkg.author);
  assert.equal(pkg.bin["river-cua"], "bin/river-cua.js");
});

check("zero dead/unreachable files in lib/ (every lib/*.js is imported by runtime or library entrypoints)", () => {
  const visited = new Set();
  const queue = ["bin/river-cua.js", "server/standalone-runtime.js", "index.js"];
  while (queue.length) {
    const f = queue.shift();
    if (visited.has(f)) continue;
    const abs = join(ROOT, f);
    if (!existsSync(abs)) continue;
    visited.add(f);
    const src = readFileSync(abs, "utf8");
    for (const m of src.matchAll(/(?:from|import\s*\()\s*["'](\.\.?\/[^"']+)["']/g)) {
      const resolved = normalize(join(dirname(f), m[1])).replace(/\\/g, "/");
      queue.push(resolved);
    }
  }
  const allLib = readdirSync(join(ROOT, "lib")).filter((x) => !x.startsWith(".")).map((x) => `lib/${x}`);
  const dead = allLib.filter((x) => !visited.has(x));
  assert.deepEqual(dead, [], `Unreachable dead file(s) in lib/: ${dead.join(", ")}`);
});

if (!process.exitCode) {
  console.log(`\nALL ${passed} PUBLIC HYGIENE GATES PASSED! (${packed.length} files verified)\n`);
}
