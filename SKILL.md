---
name: river-cua
description: RIVER CUA 4.5 — Cross-platform Computer Use MCP server for macOS (0 focus steal, 0 cursor hijack via Accessibility + SkyLight + Metal SSIM + Vision OCR), Windows (native UIAutomation/Win32 + remote Session-1 VM `win:<host>`), and Android ADB (`android:<serial>`). Includes P0 Hybrid Router & Closed-Loop Critic, P1 Continuous Stream (`stream`) & Multi-Window Swarm (`swarm`), P2 Spatial & Full-Color Drawing (`draw`), System 1 auto-compiled skill cache (<1s, 0 tokens), and 9-provider System 1.5 fast planner.
---

# RIVER CUA 4.5 — Cross-Platform Background Computer Use

**RIVER = Realtime Intelligence, Vision, Execution, Reasoning.**
Controls macOS, Windows (local or remote `win:<host>:<app>`), and Android (`android:<serial>`) applications via MCP while protecting user focus, cursor, passwords, and high-risk actions.

## Decision Order (Pick the Right Lane)

1. **System 1 + System 1.5 (`cua_act` with `action: "do"` or `cua_run_skill`) — DEFAULT FOR MULTI-STEP TASKS**
   - Checks **System 1 auto-compiled skill cache** first (`<1s`, `0` LLM tokens, parameterized across unseen inputs).
   - On cache miss, runs **System 1.5 warm multi-LLM fast planner** (9 providers: OpenAI, Claude, Gemini, Grok, Muse, DeepSeek, OpenRouter, Ollama, Custom) and auto-compiles verified runs into System 1.
2. **Continuous Stream Engine (`cua_act` with `action: "stream"`) — INFINITE FEEDS, COMMENTS & BULK EXTRACTION**
   - Native background scroll (`0` LLM calls per scroll) + structured item/OCR extraction + overlap deduplication + `stop_on_text`/`stop_on_regex` + Batch Approval Queue (`action: "batch_queue"`), plus hard CAPTCHA kill-switch.
3. **Multi-Window Parallel Swarm (`cua_act` with `action: "swarm"`) — 2–24 WINDOWS SIMULTANEOUSLY**
   - Runs `doc`, `type`, `steps`, `do`, `stream`, and `draw` jobs concurrently with strict per-window isolation (`window_id` / `title` / `pid:<num>`).
4. **Spatial & Full-Color Drawing (`cua_act` with `action: "draw"`) — CANVASES & WHITEBOARDS**
   - Vector trajectories from natural-language subjects (`subject`) OR full-color CIE-Lab K-Means++ artistic painting from any photo (`image_path`, `style: "oil"|"watercolor"|"illustration"|"photoreal"`), verified in `<0.5ms` via `SCStream`.
5. **Cross-Platform Targets:**
   - **Windows:** pass `app: "win:<host>:<app>"` from macOS/Linux (or plain app names directly on native Windows). Supports `win_targets`, `win_launch`, `win_control`.
   - **Android:** pass `app: "android"` or `"android:<serial>"`. Supports `android_devices`, `deep_link`, `observe`, `click`, `type`, `stream`.
   - **macOS Virtual Display:** `action: "vdisplay"` with `op: "start"|"move"|"restore"|"status"|"stop"`.
6. **System 2 Semantic Pipeline (`cua_act` with `action: "steps"`, `observe_after: true`) — ZERO-KEY DETERMINISTIC FLOWS**
   - Executes `click` (`label`/`role`/`near`/`labels`), `type`, `menu`, `key`, `scroll_until`, `wait_for`, `observe`, `if_exists`, `sleep` in ONE call. Save reusable workflows directly into System 1 via `cua_learn({ app, template, steps })`.

## Safety Rules
- Never bypass `needs_owner` / `blocked` / `captcha_detected` responses: stop immediately and ask the user.
- Never enter credentials into password fields (`AXSecureTextField` / `IsPassword=true` / `password="true"` are unconditionally hard-blocked).
- Prefer semantic `label` + `role` + `near` (or Windows `automation_id` / Android `resource_id`) over numeric `element_index` so skills generalize cleanly across runs.
