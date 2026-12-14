---
# Multi-agent access policy template (loaded by lib/policy.js when running in shared host mode).
# Each agent specifies allowed tools, allowed/denied apps, max_risk, optional ask_up_to, and rate limits.
# Agent keys are stored in environment variables referenced by key_env (never hardcoded in this file).
window_lock_ms: 15000
owner_yield_ms: 3000
agents:
  helper:
    name: Helper
    key_env: CUA_KEY_HELPER
    tools: [cua_observe]
    apps: ["*"]
    deny_apps: [Keychain Access, 1Password, Passwords, System Settings]
    max_risk: read_only
    per_minute: 30
---

# Agent Policy

Place a custom `CUA-AGENTS.md` in your `RIVER_CUA_HOME` directory (default `~/.river-cua/CUA-AGENTS.md`) to restrict multi-agent access when hosting a shared RIVER CUA proxy.
