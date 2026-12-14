#!/usr/bin/env node
// Auto-build native macOS Swift binaries OR native Windows C# engine after `npm install` (non-fatal if toolchain unavailable).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.RIVER_CUA_SKIP_NATIVE_BUILD === "1") process.exit(0);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

if (process.platform === "win32") {
  const winBin = join(root, "native", "build", "river-win-core.exe");
  if (existsSync(winBin)) process.exit(0);
  try {
    execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "native", "build-win.ps1")], {
      stdio: "inherit",
      timeout: 60_000,
    });
  } catch {
    console.warn("\n[river-cua] Could not auto-build native Windows engine (river-win-core.exe).");
    console.warn("  Run manually: npm run build:win\n");
  }
  process.exit(0);
}

if (process.platform !== "darwin") process.exit(0);

const axBin = join(root, "native", "build", "river-ax");
const v2Bin = join(root, "native", "build", "river-core-v2");
if (existsSync(axBin) && existsSync(v2Bin)) process.exit(0);

try {
  execFileSync("/bin/sh", [join(root, "native", "build.sh")], { stdio: "inherit", timeout: 180_000 });
} catch {
  console.warn("\n[river-cua] Could not auto-build native macOS binaries yet.");
  console.warn("  1. Run: xcode-select --install");
  console.warn("  2. Then run: river-cua build\n");
}
