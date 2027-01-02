# BotArk Documentation

Welcome to the **BotArk** documentation directory.

## 🌍 User Guides (16-Language READMEs)

- [English (Main README)](../README.md)
- [简体中文](./readme/README_zh.md) · [繁體中文](./readme/README_zh-TW.md)
- [日本語](./readme/README_ja.md) · [한국어](./readme/README_ko.md)
- [Español](./readme/README_es.md) · [Français](./readme/README_fr.md) · [Deutsch](./readme/README_de.md) · [Português (Brasil)](./readme/README_pt-BR.md) · [Italiano](./readme/README_it.md) · [Русский](./readme/README_ru.md)
- [Tiếng Việt](./readme/README_vi.md) · [Türkçe](./readme/README_tr.md) · [Bahasa Indonesia](./readme/README_id.md) · [العربية](./readme/README_ar.md) · [हिन्दी](./readme/README_hi.md)

## Feature Guides

- [Privacy & Outbound Network Inventory](../PRIVACY.md) — Code-verified list of every outbound request BotArk can make, what it sends, defaults, and how to disable each one.
- [Dispatch MCP Connector](./dispatch-mcp/README.md) — ChatGPT / Dot task delegation (local-only by default) with explicit opt-in Quick or Named Cloudflare Tunnels, tailnet-only Tailscale, and optional origin-verified Cloudflare Access JWT defense-in-depth.
- [Windows Release Code Signing (SignPath Foundation)](./release-signing.md) — Maintainer runbook for enabling gated SignPath Authenticode signing of Windows releases, the ready-to-paste Artifact Configuration XML, and how `latest.yml` / `.blockmap` are refreshed after signing.

## Design drafts

- [PeerSync](./peer-sync/README.md) — BotArk-to-BotArk pairing, human DMs, and later cross-instance rooms. Design only.

## 🔌 Platform Integration & Protocol Notes

Technical documentation for the four personal agent platforms supported in BotArk:

| Platform | Reference Doc | Highlights |
| :--- | :--- | :--- |
| **Grok Bot** (`grok.com`) | [`docs/grokbot-protocol/protocol.md`](./grokbot-protocol/protocol.md) | Sand PKCE auth, multi-agent roster sync, Connect-RPC unary & streaming calls, skills, memories, automations & cloud sandbox |
| **ChatGPT Dot** (`chatgpt.com/dots`) | [`docs/dot/protocol.md`](./dot/protocol.md) | OAuth & token import, Orbit personas, Calpico room SSE & REST, Pages, Library & cross-account memory migration |
| **Meta Muse** (`muse.ai`) | [`docs/museai/protocol.md`](./museai/protocol.md) | `Noise_XX_25519_ChaChaPoly_SHA256` WebSocket gateway, batch OTP sign-in, approvals, schedules, files & cloud VM |
| **Hark** (`hark.com`) | [`docs/hark/protocol.md`](./hark/protocol.md) | Session auth, NDJSON streaming, home cards, scheduled tasks, cloud browser preview & workspace connectors |
| **Gemini Web** (`gemini.google.com`) | [`docs/gemini-web/README.md`](./gemini-web/README.md) | Isolated Google partition sign-in, `WIZ_global_data` / `AF_initDataCallback` bootstrap, `batchexecute` `StreamGenerate` streaming, Gems & cloud history sync |
| **Fo** (`wajo.ai`) | [`docs/fo/protocol.md`](./fo/protocol.md) | Official Wajo MCP server (`mcp.api.wajo.ai/fo`), `wak_…` API key auth (OG Fo plan or higher), `ask_fo` send with `get_fo_reply` polling, conversation continuity |

### Investigated — not integrated

| Platform | Findings | Verdict |
| :--- | :--- | :--- |
| **Pickle** (`pickle.com`, 피클) | [`docs/pickle/README.md`](./pickle/README.md) | Closed mobile-only app; no public API/SDK/MCP/web client; internal app API requires Play Integrity app-proof and is prohibited by ToS and `security.txt`. No adapter. |
