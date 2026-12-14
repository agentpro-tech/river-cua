---
# Consequence classification & safety boundaries for RIVER CUA.
# Read dynamically by lib/effects.js (reloaded on edit).
# Risk tiers: read_only, reversible_write, external_comm, financial, destructive, secret.
# Secret / password fields are ALWAYS hard-blocked unconditionally.

# Button labels, menu items, and actions with irreversible or external consequences.
# Evaluated highest-severity first: financial -> destructive -> external_comm.
# Matched accent-insensitively on full word boundaries (multilingual EN + VI included).
labels:
  financial: [pay, pay now, checkout, place order, buy now, transfer, purchase, thanh toán, đặt hàng, đặt mua, mua ngay, chuyển khoản, chuyển tiền]
  destructive: [delete, remove, erase, empty trash, move to trash, uninstall, destroy, drop, xoá, xóa, xoá vĩnh viễn, dọn sạch thùng rác, bỏ vào thùng rác, gỡ cài đặt]
  external_comm: [send, submit, publish, post, confirm, reply, gửi, gửi đi, nộp, đăng bài, đăng tin, xác nhận]

# Messaging apps where bare Return/Enter sends messages and unlabeled clicks require confirmation.
messaging_apps: [telegram, messages, imessage, mail, slack, teams, zalo, whatsapp, messenger, discord, outlook, gmail, signal, line, wechat, viber, com.apple.mobilesms, com.apple.mail]

# Web messaging domains / tab titles with the same send-on-Enter protection.
messaging_web: [mail.google.com, chat.google.com, outlook.live.com, outlook.office.com, chat.zalo.me, messenger.com, web.telegram.org, web.whatsapp.com, discord.com, app.slack.com, teams.microsoft.com, gmail, zalo, messenger, telegram, whatsapp, outlook]

# Harmless utility apps where labels like "Delete" only edit local ephemeral input.
harmless_apps: [calculator, máy tính, com.apple.calculator]

# Keyboard shortcuts treated as destructive across all apps.
destructive_keys: ["cmd+delete", "cmd+forwarddelete", "shift+cmd+delete"]

# Line-break chord used when typing multi-line text (never bare Return).
line_break:
  default: [shift, return]
  apps:
    com.apple.mobilesms: [option, return]

texts:
  needs_ok: "Confirmation required: {what}. Please confirm with ⟨owner⟩ before proceeding."
  secret: "Blocked: this is a password/secret field. Ask ⟨owner⟩ to enter credentials directly."
---

# Action Consequences

Customize high-risk labels, messaging apps, destructive shortcuts, and line-break chords in this file without editing core code.
