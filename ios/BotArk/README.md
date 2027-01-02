# BotArk for iOS (Native SwiftUI · Zero-Server Companion)

<div align="center">
  <table>
    <tr>
      <td align="center" width="25%">
        <img src="../../docs/assets/ios-onboarding.png" width="100%" alt="BotArk iOS Onboarding" /><br />
        <sub><b>QR Pairing</b></sub>
      </td>
      <td align="center" width="25%">
        <img src="../../docs/assets/ios-synced.png" width="100%" alt="BotArk iOS Live Sync" /><br />
        <sub><b>5-Platform List</b></sub>
      </td>
      <td align="center" width="25%">
        <img src="../../docs/assets/ios-chat.png" width="100%" alt="BotArk iOS Chat & Approvals" /><br />
        <sub><b>Chat &amp; Approvals</b></sub>
      </td>
      <td align="center" width="25%">
        <img src="../../docs/assets/ios-sync-settings.png" width="100%" alt="BotArk iOS Zero-Server Sync" /><br />
        <sub><b>Zero-Server Sync</b></sub>
      </td>
    </tr>
  </table>
</div>

Native **SwiftUI (iOS 17+)** companion app for **BotArk Desktop**, designed around a **100% Zero-Server** architecture — no cloud account, no relay server, no third-party backend.

## ✨ Two Zero-Server Sync Channels

1. **Channel 1 — Instant QR Pairing over LAN / Hotspot / Tailscale (All 14 Platforms)**
   - On BotArk Desktop, click the **QR icon** in the left sidebar (or open **Settings → iOS 扫码同步 / Mobile Sync**) and turn on the local sync bridge (`0.0.0.0:19472`).
   - Scan the QR code with **BotArk for iOS**.
   - Your iPhone automatically discovers the fastest reachable LAN or Tailscale IP, completes a single-use pairing handshake, stores its device token in **iOS Keychain**, and opens a live WebSocket bridge.
   - Syncs **Meta Muse**, **Grok Bot**, **ChatGPT Dot**, **Hark**, **Hermes**, **Antigravity**, **Cue (Manus)**, **Orca**, **DS Bot**, **Qwen**, **Doubao**, **Today**, **Gemini**, and **Gemini Web** bots, history, streaming replies, tool calls, and 1-tap security approvals.
   - Live updates arrive as incremental `snapshot-patch-v1` deltas with epoch/revision continuity checks and automatic fallback to a full HTTP snapshot resync on any mismatch.
   - **Decision Inbox**: unified approvals with source-specific badges and icons (Hermes, Muse Sentinel, DS Bot secret inputs, Dispatch MCP, Password Vault, Mini App, Peer Sync), caller subtitles, and expandable Mini App disclosures (digest, permissions, code preview).
   - **Collaboration Rooms (协作群)**: open desktop rooms, follow live turns and task progress, send `@mention` briefs, stop a round, or tap **+** in the Rooms tab to create a new room on the paired desktop (2–6 connected desktop bots, optional initial goal, auto/manual reply mode, 1–24 turn limit). Today bots are 1-1 only (Orca bots join rooms through dedicated per-room chats) and phone-local standalone bots are not room members. Creating rooms requires a desktop that advertises `room-create-v1`; the button is hidden automatically on older desktops.
   - **Branched Rooms & Room Context**: branched rooms show a "Branched from …" banner with jump-to-parent and a "Send conclusion to parent" action on assistant replies; messages render expandable reference chips; the room inspector includes read-only Room Memory (decisions, artifacts, summary, notes) and Prompt Budget sections.
   - **Live Runs Overview (`live-runs-v1`)**: when the paired desktop reports `activeRuns`, a Live Runs card appears at the top of the Chats and Rooms tabs showing each running bot turn or room round with its platform badge, localized phase, live-ticking elapsed time, a **Stuck** badge when the desktop flags a stalled run, and the latest activity summary. Tap a row to jump straight to the bot chat or room, or tap **Stop** (with confirmation and double-tap protection) to interrupt the run via `POST /api/mobile/v1/live-runs/:runId/stop`.
   - **Transcript Export & Copy as Markdown**: the `⋯` menu in bot chats and room headers offers **Export Markdown…**, **Export JSON…** (via the iOS share sheet, using a sanitized server filename in a temporary directory that is cleaned up afterwards), and **Copy as Markdown** with a confirmation banner and a notice when the desktop shortened the export to fit mobile sync limits (`GET /api/mobile/v1/bots/:botId/export` and `/rooms/:roomId/export?format=md|json`).
   - **Prompt Templates in Composer**: templates are fetched from `GET /api/mobile/v1/prompt-templates`, cached in the store, and refreshed on connect. Typing `/` at the start of a chat or room composer opens a filtered popup (matching `trigger`/`title`; IME-safe so Japanese, Chinese and Korean composition is never interrupted). Templates with `{{variables}}` open a fill sheet before inserting into the draft — templates are never auto-sent — and `{{cursor}}`, `{{clipboard}}`, `{{date}}`, and `{{bot}}` are supported.

2. **Channel 2 — Encrypted AirDrop Offline Bundle (`.botark-sync`) & Hermes Direct Mode**
   - Even without shared Wi-Fi, export an **AES-256-GCM** encrypted `.botark-sync` file from BotArk Desktop and AirDrop it to your iPhone.
   - Optionally toggle **"附带 Hermes 直连凭据 / Include Hermes direct credentials"**: Hermes API credentials are encrypted end-to-end with AES-256-GCM and stored in **iOS Keychain**, allowing your iPhone to keep chatting directly with remote Hermes API servers via native Swift SSE even when your Mac/PC is asleep.
   - You can also add standalone Hermes servers directly inside the iOS app without a computer.

## 🛠️ Build & Install onto Your iPhone (2 Minutes)

### Requirements
- macOS with **Xcode 15+** (Swift 5.9+, iOS 17.0+ target)
- Optional: `brew install xcodegen` (if modifying `project.yml`; `BotArk.xcodeproj` is already pre-generated!)

### Run on Your iPhone or Simulator
1. Open the Xcode project:
   ```bash
   open ios/BotArk/BotArk.xcodeproj
   ```
2. Select the **BotArk** target → **Signing & Capabilities** → choose your personal Apple ID Team (free Apple ID works for personal device installation).
3. Connect your iPhone via USB (or pick an iOS 17+ Simulator) and press **`⌘R`** to build and run!

### Regenerate Project & Run Unit Tests via CLI
```bash
cd ios/BotArk
xcodegen generate
xcodebuild test \
  -project BotArk.xcodeproj \
  -scheme BotArk \
  -destination 'platform=iOS Simulator,name=iPhone 17e' \
  CODE_SIGNING_ALLOWED=NO
```

## 🔐 Security Model
- **Zero Cloud Servers**: All traffic stays strictly on your local network, personal hotspot, Tailscale mesh, or AirDrop.
- **Single-Use QR Pairing**: Each QR code contains a 256-bit (32-byte) single-use `pairToken` (10-minute TTL) and an ephemeral 256-bit AES-256-GCM transfer key (`CryptoKit.AES.GCM.SealedBox(combined:)` binary-compatible with Node.js `crypto`).
- **Tailscale / Localhost Bind Mode**: In `Settings → Mobile Sync`, Desktop can restrict the bridge to loopback and Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) peers only and advertise only those hosts in the QR code; plain-LAN requests are refused with `403` before any authentication.
- **Per-Device Revocable Tokens**: Each paired device receives a 32-byte (256-bit) Bearer token; Desktop stores only SHA-256 hashes of issued iPhone tokens (`0600` local file) and lets you revoke any paired device in one click.
- **iOS Hardware Keychain**: Paired desktop tokens and direct Hermes API keys are stored in iOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).


### Localization

BotArk's iOS interface follows the app language selected by iOS. English is the
development language and fallback; Simplified Chinese, Korean, and Japanese are
bundled alongside it. Third-party web pages, agent output and server-provided
messages retain their original language.

For app-owned copy, use `String(localized:)` and update the corresponding
`Resources/en.lproj`, `Resources/zh-Hans.lproj`, `Resources/ko.lproj` and
`Resources/ja.lproj` entries. Keep format placeholders consistent across
languages. Camera and local-network prompts use the `InfoPlist.strings` tables.
The unit test suite verifies that every `en` key exists in `zh-Hans`, `ko`, and
`ja` with identical format specifiers.

When adding a new `.lproj` locale or Swift source file without `xcodegen`
installed, register it in both `project.yml` (new `.lproj` folders under
`Resources` are picked up automatically, including `knownRegions` and variant
groups) and `BotArk.xcodeproj/project.pbxproj` (`PBXFileReference`,
`PBXBuildFile`, group children, `knownRegions`, and `PBXVariantGroup` children).
