# RIVER CUA 4.5

> **RIVER** = **R**ealtime **I**ntelligence, **V**ision, **E**xecution, **R**easoning

**Cross-platform Computer Use MCP server** for **macOS, Windows, and Android ADB** — built for **Claude Desktop, Claude Code, Codex, Cursor, Windsurf, Gemini CLI, Antigravity**, and any MCP client.

Delivers **zero focus stealing**, **zero cursor hijacking**, **native Windows UIAutomation/Win32 (zero dependencies)**, **10-window parallel swarm execution**, **continuous "Scroll-the-Internet" Stream-CRUD**, **full-color CIE-Lab K-Means++ artistic painting (`ui_draw`)**, and a **3-tier cognitive architecture** supporting **9 LLM providers** (plus **Zero-Key Mode**).

---

## Platform Matrix

| Platform | Engine | Setup | Capabilities |
|---|---|---|---|
| **macOS** *(arm64 / x86_64)* | Native Swift `river-ax` + `river-core-v2` + optional ObjC `river-vdisplay` | Auto-built on `npm install` *(requires Xcode CLT)* | 0-focus-steal Accessibility + SkyLight, Metal GPU SSIM (`<0.5ms`), Vision OCR (`vi-VN`/`en-US`), 10-window swarm, full-color `draw`, virtual display isolation |
| **Windows 10/11** *(x64 / ARM64)* | Native C# `river-win-core.exe` *(built-in .NET 4.x `csc.exe`, zero external SDKs)* | Auto-built on `npm install` *(or `river-cua build`)* | Local stdio UIAutomation + Win32 + `PrintWindow` background capture + **Remote Session-1 HTTP daemon (`--serve --port 5960`)** controllable from macOS/Linux via `app: "win:<host>:<app>"` |
| **Android** *(via ADB)* | Native `adb` UIAutomator XML + deep links | Install `adb` (`platform-tools`) | 0% desktop touch, multi-device parallel `observe` / `click` / `type` / `deep_link` / `stream`, `password='true'` redaction |
| **Linux** | Remote MCP client | `npm install -g river-cua` | Drives remote Windows hosts (`win:<host>`) and connected Android devices (`android:<serial>`). Native Linux desktop automation is not yet wired into the MCP runtime (`docker/` contains standalone Wayland paint benchmark sources). |

---

## Why RIVER CUA?

### 1. Head-to-Head Speed & Token Efficiency (7 Realistic Desktop + Web Workflows)
Measured on 25-post feed scrolling, channel browsing, multi-reactions, multi-line Unicode replies, live search, form composer, 29-button Calculator chain, and native Finder (`35/35 PASS`, `0` shell cheats, `0` focus steals on macOS):

| Engine | Pass | Total (7 tasks) | Median (`p50`) | Speedup vs Baseline | Input Tokens | Focus Stolen |
|---|---:|---:|---:|---:|---:|---:|
| OpenAI ChatGPT CUA (`cua_repl` / Sky) | 7/7 | `286.52s` | `36.17s` | `1.00×` | `3,748,137` | 0/7 |
| TryCua `cua-driver 0.55.0` | 7/7 | `236.55s` | `26.81s` | `1.21×` | `3,211,473` | 0/7 |
| **RIVER CUA — System 2** *(same host LLM)* | 7/7 | `131.69s` | `13.79s` | **`2.18×`** | `1,485,132` | **0/7** |
| **RIVER CUA — System 1.5** *(Cold Start, 0 skills)* | 7/7 | **`37.95s`** | **`4.73s`** | **`7.55×`** | **`32,331`** *(116× less)* | **0/7** |
| **RIVER CUA — System 1** *(Auto-compiled, unseen params)* | 7/7 | **`10.54s`** | **`1.01s`** | **`27.20×`** | **`0`** *(100% saved)* | **0/7** |

### 2. Multi-Window Parallel Swarm & Continuous Stream-CRUD Stress Proof (30 Live Windows)
Measured live on macOS with independent automated grading (`0` cross-window bleeds, `0` focus steals, `0` cursor hijacks):

| Scenario (`cua_act`) | Windows | Result | Wall Time | Parallel Speedup | Focus / Cursor |
|---|---:|---|---:|---:|---|
| **10 Docs Simultaneously** (`swarm` `kind:"doc"`) | 10 `TextEdit` | **10/10 exact** (`0` bleeds) | **`438 ms`** | **`9.98×`** | `front_unchanged: true`, `cursor_moved: false` |
| **10 Canvases Drawing 10 Subjects** (`swarm` `kind:"draw"` + `ui_interleave`) | 10 Native `NSWindow` | **10/10 drew ink** + **10/10 SCStream verified** | **`2.57 s`** *(interleave `17.1 ms`)* | **Native 10-way** | `front_unchanged: true`, `cursor_moved: false` |
| **10 Chat/Feed Rooms Continuous Scroll-Extract-CRUD + CAPTCHA Kill-Switch** (`swarm` `kind:"stream"`) | 10 isolated PIDs + 1 CAPTCHA | **160/160 unique posts** + **10/10 unique replies** (`0` bleeds) + CAPTCHA hard-stop | **`24.7 s`** | **`9.64×`** | `front_unchanged: true`, `cursor_moved: false` |

---

## Core Capabilities (v4.5)

- **3-Tier Cognitive Architecture:**
  - **System 1 (`<1s`, `0` LLM tokens):** Auto-compiled parameterized skill cache in `~/.river-cua/cua/skills-v2.json`. Parameters are extracted *only* from the user's goal text (never from untrusted screen content).
  - **System 1.5 (`~2–5s` cold start):** Warm multi-LLM fast planner across **9 providers** (or **Zero-Key Mode** where your host MCP client acts as the brain and compiles reusable skills via `cua_learn`).
  - **System 2 (Native OS Engines):** macOS `river-ax` + `river-core-v2` + `river-vdisplay`, Windows `river-win-core.exe`, and Android ADB.
- **P0 Hybrid Capability Router & Closed-Loop Critic:** Classifies surface + intent in `<20ms` (`canvas_spatial`, `stream_scroll`, `swarm_parallel`, `vision_fallback`, `ax_ui`) and verifies visual/AX mutations in `<0.5ms`.
- **P1 Continuous Stream Engine (`stream`) & Multi-Window Swarm (`swarm`):** Zero-LLM background scrolling with SHA-1/overlap deduplication, ROI OCR cropping, `stop_on_text`/`stop_on_regex`, Batch Approval Queue (`batch_queue`), and hard CAPTCHA kill-switch.
- **P2 Spatial & Full-Color Artistic Drawing (`draw`):** Natural-language vector drawing + **v4.4 Full-Color Painter (`image_path`)** using perceptual CIE-Lab K-Means++ palette decomposition, structure-tensor brushwork (`oil`, `watercolor`, `illustration`, `photoreal`), and zero-hardcode Auto Color-Picker discovery.
- **v4.5 Native & Remote Windows Engine (`river-win-core.exe`):** Zero-dependency C# UIAutomation + Win32 + `PrintWindow` daemon. Runs locally via stdio on Windows 10/11, OR remotely in Session 1 (`--serve --port 5960 --token-file ...`) from macOS/Linux over LAN/Tailscale with automatic SSH loopback fallback.

---

## 1-Minute Quickstart

### Install

```bash
# Option A: Install globally from npm
npm install -g river-cua
river-cua doctor

# Option B: From source
git clone https://github.com/agentpro-tech/river-cua.git
cd river-cua
npm install      # installs yaml & auto-compiles native engine for macOS or Windows
npm link
river-cua doctor
```

#### Prerequisites
- **Node.js `>= 20`**
- **macOS:** Xcode Command Line Tools (`xcode-select --install`), plus **Accessibility** and **Screen Recording** permissions granted to your terminal / MCP client in **System Settings → Privacy & Security**.
- **Windows 10/11:** Built-in Windows `.NET Framework 4.x` (`csc.exe` is preinstalled on Windows 10/11 — no Visual Studio required).

### Connect Your MCP Client

```bash
# Claude Code
claude mcp add --transport stdio river-cua -- river-cua mcp

# Claude Desktop (macOS & Windows auto-detected)
river-cua setup claude-desktop --write

# Codex / Cursor / Windsurf / Antigravity / Gemini CLI
river-cua setup codex
river-cua setup cursor
river-cua setup windsurf
river-cua setup antigravity
river-cua setup gemini-cli
```

> **Zero-Key Mode:** Omit all LLM API keys to let your host client (Claude, Codex, Cursor, Antigravity) drive `cua_observe` + `cua_act(action:"steps"|"draw"|"stream"|"swarm")` directly and compile `<1s` zero-token workflows via `cua_learn`.

### Remote Windows VM / PC Control (from macOS or Linux)

On the Windows host (inside interactive Session 1, e.g. Scheduled Task `LogonType Interactive`):
```powershell
river-cua build
.\native\build\river-win-core.exe --serve --bind 127.0.0.1 --port 5960 --token-file "$env:USERPROFILE\.config\river-cua\win.token"
```
*(Bind `0.0.0.0` only behind a private Tailscale/LAN firewall rule restricted to your trusted subnet.)*

From macOS/Linux, register the host in `~/.config/river-cua/windows-hosts.json` or call directly:
```json
{ "app": "win:my-win-pc:Calculator" }
```

---

## Supported System 1.5 LLM Providers

Run `river-cua providers` to inspect active configuration. Set **any one** environment variable (or override per-call with `provider` & `model`):

| Provider | Env Var(s) | Default Fast Model | Protocol |
|---|---|---|---|
| **OpenAI** | `OPENAI_API_KEY` | `gpt-5.4-mini` *(priority)* | Responses API |
| **Anthropic Claude** | `ANTHROPIC_API_KEY` | `claude-haiku-4-5` | Messages API |
| **Google Gemini** | `GEMINI_API_KEY` / `GOOGLE_API_KEY` | `gemini-2.5-flash` | `generateContent` JSON |
| **xAI Grok** | `XAI_API_KEY` / `GROK_API_KEY` | `grok-4-fast` | OpenAI-compatible Chat |
| **Meta Muse** | `META_API_KEY` / `MUSE_API_KEY` / `MODEL_API_KEY` | `muse-spark-1.3` | Meta Model API |
| **DeepSeek** | `DEEPSEEK_API_KEY` | `deepseek-chat` | OpenAI-compatible Chat |
| **OpenRouter** | `OPENROUTER_API_KEY` | `google/gemini-2.5-flash` | OpenAI-compatible Chat |
| **Ollama (Local / Free)** | `OLLAMA_HOST` | `qwen2.5:7b` | Local `127.0.0.1:11434/v1` |
| **Custom OpenAI-Compatible** | `RIVER_CUA_BASE_URL` (+ optional `RIVER_CUA_API_KEY`) | `RIVER_CUA_MODEL` | Any `/v1/chat/completions` |

---

## Safety, Privacy & Technical Disclosures

- **Password / Secret Fields:** Unconditionally hard-blocked across macOS (`AXSecureTextField`), Windows (`IsPassword=true` enforced in both JS and C#), and Android (`password="true"` redacted). Even `confirm: true` cannot bypass this boundary.
- **CAPTCHA / Anti-Bot Kill-Switch:** Immediately stops with `captcha_detected: true, needs_owner: true` whenever any CAPTCHA, Turnstile, or human-verification gate is detected — never attempts to bypass anti-bot protections.
- **Concurrency-Safe Consequence Gate:** High-risk actions (`external_comm`, `financial`, `destructive`) require explicit per-call `confirm: true` isolated via Node `AsyncLocalStorage`, preventing confirmation state from leaking across concurrent MCP calls.
- **Sensitive Path Protection:** File dialogs hard-block credential paths (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.env`, Keychains, private key files).
- **Redacted Audit Log:** Every call is logged to `~/.river-cua/logs/audit.jsonl` with typed text, secrets, and tokens redacted.
- **macOS Private SPI Notice:** `river-core-v2` and `river-vdisplay` dynamically probe macOS private frameworks (`SkyLight`, `CGVirtualDisplay`, `_AXObserverAddNotificationAndCheckRemote`) for zero-focus-steal background input and headless virtual displays. Because Apple may modify private SPIs in future macOS releases, every SPI lookup degrades gracefully to standard macOS Accessibility / Polite HID fallback with human-yield protection (`>38px` cursor movement immediately aborts with a 6s cooldown).
- **Remote Host Proxy Mode:** Point the same CLI to a central RIVER CUA host via `RIVER_CUA_URL=http://127.0.0.1:5959` (`river-cua --host <url> mcp`).

---

## Testing

```bash
npm run test:all   # Full cross-platform unit, mutation, security concurrency, & public hygiene suite
npm run test:e2e   # Live macOS standalone MCP stdio E2E test on Calculator (zero external daemon)
```

## License

MIT — see [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
