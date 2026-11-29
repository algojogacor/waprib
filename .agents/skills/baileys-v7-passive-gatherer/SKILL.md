---
name: baileys-v7-passive-gatherer
description: "Project-specific rules for @whiskeysockets/baileys 7.0.0-rc14 passive personal-account gathering in waprib."
---

# Baileys v7 Passive Gatherer Rules

## Supply-Chain & Version Pinning

- Use ONLY the official package `"@whiskeysockets/baileys": "7.0.0-rc14"` (exact pin, no `^` or `~`).
- NEVER install third-party Baileys forks (`@ranstech/baileys`, `@hbmodsofc/baileys`, `@sakataa/baileys`, etc.).
- Always pass `version` fetched from `await fetchLatestBaileysVersion()` into `makeWASocket()` (with a logged static fallback only if offline).

## v7 Breaking Changes & Quirks

- `printQRInTerminal` is deprecated/removed: handle `qr` in `connection.update` via `qrcode-terminal` (and `sock.requestPairingCode(phone)` if pairing code mode is selected).
- Wrap auth keys with `makeCacheableSignalKeyStore(state.keys, logger)` so v7 keys (`lid-mapping`, `device-list`, `tctoken`) perform cleanly.
- Use `isPnUser` / `isLidUser` (never `isJidUser`, removed in v7) and `jidNormalizedUser` to strip device suffixes (`:14@`).
- Capture `key.remoteJidAlt` and `key.participantAlt`, plus `lid-mapping.update` and `messaging-history.set.lidPnMappings`, to map `@lid` <-> `@s.whatsapp.net`.
- Unwrap message containers using Baileys `normalizeMessageContent()` while recording wrapper flags (`is_view_once`, `is_ephemeral`, `is_edited`) before unwrapping.

## Live-Only & Passive Safety (Phase 1)

- **Hard Phase 1 Invariant:** ZERO outbound actions (`sendMessage`, `readMessages`, `sendPresenceUpdate('composing')`, `groupParticipantsUpdate`, etc.) anywhere in Phase 1.
- Set `markOnlineOnConnect: false` and `emitOwnEvents: true` (capture `fromMe` messages sent from the user's phone/other devices).
- **Live-Only Guard:** Do NOT pass `shouldSyncHistoryMessage: () => false` blindly (Baileys `Socket/socket.ts` warns that disabling all sync blocks initial LID mappings and causes session instability). Instead:
  - Set `syncFullHistory: false`.
  - Allow only `INITIAL_BOOTSTRAP`, `PUSH_NAME`, `NON_BLOCKING_DATA` in `shouldSyncHistoryMessage` while rejecting `FULL`, `RECENT`, `ON_DEMAND`, `INITIAL_STATUS_V3`.
  - When `captureHistoryMessages === false` (Live-Only default), the `messaging-history.set` handler persists ONLY contacts, chats, and LID mappings — discarding historical `messages` and media.
- Route `status@broadcast` exclusively to the in-memory 24-hour TTL buffer (`status-buffer.ts`), never to SQLite or disk media.
- Persist `auth_state/` completely isolated from `TurFpeak` and `wa-gateway` (`chmod 700`).
