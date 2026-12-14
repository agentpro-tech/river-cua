---
# Environment & OS metadata for RIVER CUA (loaded dynamically by lib/mac.js).
# Keeps platform names, aliases, and display patterns out of core code.

# Optional external fallback driver paths (not required for standalone native operation).
drivers:
  cua_driver: ~/.local/bin/cua-driver
  cua_app: /Applications/CuaDriver.app

# Default browser metadata for browser-aware routing.
browser:
  name: Google Chrome
  short: Chrome
  bundle: com.google.Chrome
  bundles: [com.google.Chrome, com.google.Chrome.beta, com.google.Chrome.dev, com.google.Chrome.canary]
  words: [chrome, google chrome, browser]

# Host assistant apps to avoid accidentally closing or scrolling.
self:
  bundles: [com.github.Electron]
  names: [⟨AGENT⟩]
  misheard: []

# Terminal apps recognized by bundle identifier.
terminals:
  com.apple.Terminal: Terminal
  com.googlecode.iterm2: iTerm2

# Common shorthand aliases -> macOS application names (case- and accent-insensitive).
app_aliases:
  settings: System Settings
  system preferences: System Settings
  chrome: Google Chrome
  vs code: Visual Studio Code
  vscode: Visual Studio Code
  terminal: Terminal
  may tinh: Calculator
  ghi chu: Notes
  lich: Calendar
  nhac: Music
  cai dat: System Settings
  tin nhan: Messages
  anh: Photos
  thu: Mail
  ban do: Maps
  nhac nho: Reminders
  dong ho: Clock
  danh ba: Contacts

# Generic display vendor matchers.
displays:
  - { name: Studio Display, said: "apple|studio",   match: "studio display|apple" }
  - { name: LG,             said: "\\blg\\b",       match: "^lg|ultrafine" }
  - { name: Dell,           said: "dell",           match: "dell" }
  - { name: Samsung,        said: "samsung",        match: "samsung|odyssey|^ls?\\d|^lc" }
  - { name: BenQ,           said: "benq",           match: "benq" }
  - { name: ASUS,           said: "asus",           match: "asus|rog" }

web:
  search: "https://www.google.com/search?q={q}"
  video_search: "https://www.youtube.com/results?search_query={q}"
  search_words: [google, web, internet]
  video_words: [youtube]
  page_words: [webpage, website, google, youtube]
  vendor_words: [google, microsoft, apple, adobe]

music:
  words: [song, track, music]
  apps: [Spotify, Music, Apple Music]
  list_words: [spotify, youtube]

platform_words: [System Settings, Finder]

examples:
  several: "'open Notes and search meeting notes', 'move Chrome left and open Spotify'"
---

# Machine Configuration

Place a customized copy of `MAC.md` inside your `RIVER_CUA_HOME` directory (default `~/.river-cua/MAC.md`) to override browser, terminal, display, or app alias defaults.
