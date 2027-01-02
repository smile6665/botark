# PeerSync: BotArk-to-BotArk messaging

**Status:** PR 4 adds an optional self-hosted opaque micro-relay. Direct LAN / Tailscale remains primary.
**Upstream:** [qybaihe/botark#175](https://github.com/qybaihe/botark/issues/175). P0 clarifications below are decided. P1 items are gates on later PRs.

Two BotArk profiles pair and exchange human DMs. Later, each owner can dispatch **their own** local bots into a shared room. Platform logins never leave the machine that holds them.

```
 Desktop A (one userData profile)                         Desktop B
 ┌────────────────────────────────────────┐
 │ Sidebar PeerList / Settings / Peer DM  │
 │   preload  bothub:peer-sync:*          │
 │ src/main/peerSync/                     │
 │   idKey in securityVault (safeStorage) │
 │   metadata in userData/peer-sync/      │
 │   Noise_IKpsk2_25519_AESGCM_SHA256     │
 │   local bot runs here, on A's logins   │
 └──────────────────┬─────────────────────┘
                    │  direct LAN / Tailscale WebSocket
                    │  (PR 4: optional opaque micro-relay)
                    v
                 Desktop B — B's logins stay on B
```

`src/main/mobileSync/` stays the same-user phone bridge. PeerSync does not call it.

## 1. Goals, non-goals, phases

**Goals.** Short-lived invite/QR, mutual accept, revoke. Human-only DM over a direct socket. An authenticated `hello` that ignores unknown future types. Remote input stays tainted at a main-process boundary.

**Non-goals.** Replacing mobile sync or copying a peer identity onto a phone ([#110](https://github.com/qybaihe/botark/issues/110)). A BotArk cloud account or a hosted relay. Sharing any platform token. Writing peer chats into local collaboration rooms. Korean locale (its own PR).

| PR | Lands | Behavior |
| --- | --- | --- |
| 1 | This doc | None |
| 2a-i | Mechanical move to `src/main/crypto/noise/` | Muse XX vectors byte-identical |
| 2a-ii | Identity, invite, `peerStore` | No socket |
| 2b | WebSocket, Noise session, envelope, outbox/ack, human DM UI | `dm.v1` only |
| 3a | Group rooms | Roster, fan-out, author signatures |
| 3b | Bot dispatch and guardrails | Owner-scoped bots, separate runner |
| 4 | Optional self-hosted micro-relay | Ciphertext only, per-recipient rate caps |

## 2. Module boundary and crypto

Mobile sync treats a paired phone as the same user. `POST /api/mobile/v1/pair` can return Hermes credentials (`directCredentialsEnc`). A peer is a different account. PeerSync does not import the mobile server, its channels, or its snapshot types.

| | Mobile sync (unchanged) | PeerSync |
| --- | --- | --- |
| Code | `src/main/mobileSync/`, `src/shared/mobileSync.ts` | `src/main/peerSync/`, `src/shared/peerSync.ts` |
| IPC | `bothub:mobile-sync:*` | `bothub:peer-sync:*` via `registerPeerSyncIpc()` beside `registerMobileSyncIpc()` |
| Secrets | Device token hashes on disk | `internal.peer-sync.idKey` in `securityVault` |
| Other state | — | `userData/peer-sync/` |
| Listener | `19472`, `0.0.0.0`, `/api/mobile/v1/ws` | Preferred port `38471`, private/Tailscale bind, other path |

**Lift sources.** `src/main/muse-native/noise.ts` is `Noise_XX_25519_AESGCM_SHA256`, initiator only, empty prologue, AES-GCM. `writeMessage3` (`noise.ts:192`) does `genX25519()` — a **new ephemeral static key every handshake**. `src/main/dsbot/dsBotNoise.ts` is a different cipher (`ChaChaPoly`) but is the full IK initiator **and** responder: `DsBotNoiseIkSession` (lines 434–502) takes `remotePublicKey` as `expectedRemoteStatic` and `destroy()`s the session if the decrypted static key does not match. Shared code is `src/main/crypto/noise/` (`CipherState`, `SymmetricState`, `HandshakeState`, XX and IK, both roles). `muse-native/noise.ts` re-exports the XX initiator. Do not fold DS Bot’s ChaChaPoly into Muse’s wire format.

`HandshakeState` accepts an **injected** static keypair. When it is omitted, Muse still generates the ephemeral static at `writeMessage3`, so existing vectors stay byte-identical. PeerSync injects the vault key. Every cipher state has `destroy()` that zero-fills the key, matching `ChaChaCipherState.destroy()` (`dsBotNoise.ts:324`). A long-lived socket re-handshakes while the JS nonce is still below `2^53`.

**Pattern.** `Noise_IK` fits a QR that already embeds the responder’s static key. Symmetric dialing, or a short code with no embedded key, would be `Noise_XX` plus SAS. PeerSync does not do that. The pattern is `Noise_IKpsk2_25519_AESGCM_SHA256`: the 32-byte invite secret is the PSK mixed at `psk2`, so it keys the handshake hash and the SAS. The prologue binds protocol version, header, and `inviteId` (not the raw token). The same secret is the only copy of the token, and it rides inside encrypted `msg1`. It is **never** a `ws://` query parameter or header.

**Keys.** One vault seed. Domain-separated HKDF only — never the raw seed as both scalars:

- `info = "botark/peer-sync/x25519/v1"` → Noise static key
- `info = "botark/peer-sync/ed25519/v1"` → signs `RoomRoster`, `BotCert`, and bot replies

The encrypted handshake payload carries `signPub` and an Ed25519 signature over the Noise `handshakeHash`. `peerId = base64url(SHA256("botark-peer-v1" || staticPub || signPub))` — full digest, that encoding everywhere. After both owners Accept, each side pins `expectedRemoteStatic` and requires it on every reconnect (same check as `dsBotNoise.ts:502`).

**Fail closed.** `securityVault.ts` `encryptPayload` (line 164) throws when `safeStorage` is unavailable, including Linux with no keyring, and will not write plaintext. PeerSync then stays disabled. Settings explains that. There is no plaintext key file.

**Primitives.** `src/main/crypto/primitives.ts` holds `randomToken`, `sha256`, `safeEqual`, and base64url. PR 2a-i does not edit `mobileSyncCrypto.ts` or its CryptoKit combined layout. PeerSync does not call `deriveKeyFromPassphrase` or `fingerprintFromKey`.

Public peer state only, via `writeJsonAtomic(..., 0o600)`: `userData/peer-sync/peers.json`, `transcripts/`, `outbox.json`. Not `botark-collaboration-rooms`, not `mobile-sync-devices.json`.

## 3. Pairing, hello, transport

1. QR is `botark://peer-invite`: static public key, `signPub`, one-time token, hosts, port, expiry. Not `botark://pair`, so `parsePairingUri` and `/api/mobile/v1/pair` cannot redeem it.
2. TTL is 10 minutes (`PAIR_TTL_MS`). Single-use. Only `sha256` of the token is stored. The raw token is not a socket header.
3. Noise IKpsk2 runs. Encrypted handshake payload includes `hello` (below), `signPub`, and the signature over `handshakeHash`. Both desktops show the 6-digit SAS. **No DM until both owners Accept.**
4. Revoke writes a **local tombstone** for that static key so it cannot reconnect. An inbound `pair.revoke` is only a signal. It does not delete local history.

**Strike rule.** A failed-attempt counter increments only when `msg1` decrypts and the token inside it does not match (`safeEqual`). Unauthenticated garbage does not count and must not delete the invite. Also required: a per-IP rate limit, a small cap on concurrent handshakes, and a handshake timeout. Five counted failures drop that invite.

### Deep links (`botark://peer-invite`)

Clicking a `botark://peer-invite?…` link (in a browser, chat app, or terminal) opens BotArk and pre-fills the **Pair a desktop** dialog for review ([#263](https://github.com/qybaihe/botark/issues/263)). Implementation: `src/main/peersync/deepLink.ts`, wired in `src/main/index.ts`, preload `peerSync.onInviteLink`, and `src/renderer/src/services/peerInviteLinkBridge.ts`.

**Registration per platform.** `electron-builder.config.cjs` declares `{ name: 'BotArk', schemes: ['botark'] }` beside `cuedev` and `today-connector`, which emits `CFBundleURLTypes` on macOS and `MimeType=x-scheme-handler/botark;` in the Linux `.desktop` entry (`.deb` and AppImage). At startup, packaged builds also call `registerPeerInviteProtocol()` best-effort:

- **macOS:** `app.setAsDefaultProtocolClient('botark')` if not already default (`Info.plist` already declares the scheme).
- **Windows:** `app.setAsDefaultProtocolClient('botark')` writes `HKCU\Software\Classes\botark` (NSIS does not register URL schemes at install time).
- **Linux `.deb`:** `app.setAsDefaultProtocolClient('botark')` via `xdg-settings` against the installed `botark.desktop`.
- **Linux AppImage:** no system `.desktop` exists, so BotArk writes `$XDG_DATA_HOME/applications/botark-peer-invite.desktop` (or `~/.local/share/applications/…`) with `Exec` pointing at `$APPIMAGE` (never the ephemeral `/tmp/.mount_*` path) and runs `xdg-mime default` without a shell, matching `cueDesktopHandoff.ts`.
- **Unpackaged / dev:** registration is skipped so `npm run dev` never steals `botark://` from an installed BotArk. Links still work when passed on argv (`electron . 'botark://peer-invite?…'`). Any registration failure degrades to paste-only with a static warning; it never crashes startup.

**Delivery paths.** macOS delivers `open-url` (which can fire before `app.whenReady()`); Windows and Linux deliver the URL on cold-start `process.argv` or, when BotArk is already running, on `second-instance` argv (the single-instance lock is unchanged). A valid link brings the existing window to the front — including out of the tray or a login-item `--hidden` start — and is queued until both the main window and the renderer's `onInviteLink` listener are ready, then delivered once. The same invite (by `SHA-256` of its nonce, bounded to 32 entries) is never delivered twice in one process, and a newer link replaces an undelivered one.

**Security.** A deep link is untrusted input. `parsePeerInviteDeepLink` caps raw length, strips one pair of wrapping quotes, rejects any whitespace, control character, or `#` fragment (which WHATWG `URL` would otherwise strip or hide), requires the `botark://` scheme, and then runs the **same** `decodeInvite` validator as the paste path (host `peer-invite`, query-key allowlist, canonical X25519/Ed25519 keys, LAN/Tailscale endpoint allowlist, 1 s–10 min TTL, clock skew, expiry). Malformed, oversized, expired, or unknown `botark://` paths are ignored without crashing. Opening a link **never** starts PeerSync, dials, or accepts a peer: the user still selects **Listen** and **Pair**, both desktops show the 6-digit SAS, and DMs stay blocked until both owners **Accept**. Raw URLs are never logged because the token carries the pairing secret.

**`hello` (authenticated, inside the handshake).** PR 2 sends only `dm.v1`. It does not advertise disabled names.

```json
{ "caps": ["dm.v1"], "minVersion": 1, "maxVersion": 1 }
```

Usable capabilities are the intersection; versions must overlap. Unknown types are rejected with a user-visible “unsupported message type”, not applied and not turned into a room. No `zod`. Validators are hand-written in the style of `validateMobileRoomCreateInput`, and bytes are decoded with `new TextDecoder('utf-8', { fatal: true })`.

After the split, DM payloads are JSON inside Noise transport (`v`, `id`, `type: "dm"`, `from`, `body`). `from` must match the pinned static key. `id` is the idempotency key and is **persisted across reconnects**. Ack is `{ "v": 1, "type": "ack", "id": "…" }`.

Hosts come from `discoverReachableLanHosts()` (LAN, then Tailscale `100.64.0.0/10`). Bind those addresses only, not `0.0.0.0`, and do not put `127.0.0.1` in a real invite. The preferred listen port is `38471`. If every bind of that port fails with `EADDRINUSE`, PeerSync tries the next free ports, 32 in total: `38471`, then `38473`–`38503`. It skips `38472`, the default self-hosted relay port, and never binds `19472`. The invite and the handshake endpoints carry the port actually in use. Each profile stores that port in `userData/peer-sync/listen.json` so a restart keeps the same endpoint when it is still free. The file is only a hint: an unreadable file or a port below 1024 is ignored. A firewall that allows PeerSync has to allow the port shown in Settings, which can be a fallback port when two profiles run on one computer. Other bind errors still fail the start.

When a stored endpoint refuses, resets, times out, or answers without completing the pinned handshake, reconnect also probes that 32-port window on the same host. Probes run eight at a time with a 400 ms limit on each step, and skip this desktop's own listener and the endpoints of directly connected peers. Sweeps back off per peer from 2 s to 60 s, plus up to 25% jitter, and reset once a direct link is up. The stored endpoint itself is still retried at the normal redial pace. A peer that moved outside the window needs a new invite or a later handshake. A listener accepts 120 direct upgrades per IP per minute, of which at most 20 may be pairing attempts, so reconnects cannot use up the pairing limit.

IPC mirrors `MOBILE_SYNC_CHANNELS` under `bothub:peer-sync:` (`get-state`, `start`, `stop`, `rotate-invite`, `accept`, `decline`, `revoke`, `send`, `state-changed`, `inbound`) and uses the desktop-window check from `registerWorkspaceIpc`.

Socket limits that PR 2b must ship (also gate 4): `maxPayload: 65536` set on the server **before** it buffers; binary frames only; one active socket per peer, keeping the side whose `peerId` is lexicographically smaller; a bounded outbox that pauses while `bufferedAmount` is over its cap.

## 4. Group rooms and bot dispatch

Not a `CollabRoom`. Do not call `addMemberToRoom`, `submitBrief`, or `memberReply`.

**PR 3a — `RoomRoster`.** Admin Ed25519 signature, `epoch`, `prevHash` (epoch 1 uses an all-zero previous hash), at most 16 participants including bots. Fields: `roomId`, `title`; `members[]` of `peerId`, `role`, `joinedEpoch`; `bots[]` of opaque `botRef`, `ownerPeerId`, `displayName`, `certId`. No account id, `sessionId`, or `hermesSessionKey`. Delivery is the existing 1:1 Noise sessions. `directTo` lets the admin forward to a member who has not paired with the sender, so joining only requires pairing with the admin. Noise on that hop authenticates the **admin**, not the author — see gate 2. Order is `(lamport, from, id)`. Transcript starts at `joinedEpoch`. Rename is a roster update. Mute and archive are local. Leave is a roster update.

**PR 3b — `BotCert`.** No bot key. The owner signs the cert and each reply with the Ed25519 key.

```json
{ "roomId": "…", "botRef": "…", "scopes": ["room.reply"], "exp": 0 }
```

`room.reply` only. `exp` ≤ 30 days. Recall lists that `certId` on the next roster. Dispatch calls `createIsolatedModel` in `src/main/peersync/isolated-adapters.ts`. Only an adapter that can guarantee one history-free, tool-free, file-free completion is eligible. Today that is the Gemini API Key, Qwen DashScope API Key and Doubao (Volcengine Ark) API Key paths (`isolatedRun`). Every other adapter is rejected with a reason and never falls back onto a stateful session. Default summon is the owner. A remote message does not start a run. Hop count, replies per hour, and a byte budget apply. One revoke drops the peer; one recall drops that bot.

**UI.** `Sidebar.tsx`: Workspace, pinned rooms, `BotList`, `RoomList`, footer → Settings `mobile-sync`. Add Peers between `BotList` and `RoomList`. Add settings tab `peer-sync` beside `mobile-sync` (`botStore.ts`, `SettingsView.tsx`). QR via the existing `qrcode` package (`MobileSyncSettingsPanel`). Do not reuse `selectedBotId` (`App.tsx` routes that to `RoomView` or `ChatArea`). `PeerSyncBridge` on `BotHubBridge` and `src/preload/index.ts`. New files: `src/main/peerSync/peerSyncIpc.ts`, `src/renderer/src/services/peerSyncBridge.ts`, `PeerList.tsx`, `PeerPairingDialog.tsx`, `PeerDmView.tsx`. Room controls sit beside `RoomInspectorPanel`, not on `useRoomDropTarget`.

## 5. P1 gates (before 3a / 3b / 4)

1. **Structural taint.** A JSON `tainted: true` flag is not an enforcement boundary. One main-process ingest returns a branded type and never feeds renderer `useRooms`. The PR 3b runner must not call `roomStore.memberReply` or `submitBrief`: those inject `[TOOL]` workspace instructions (`roomStore.ts`) and the prompt in `model.ts` parses `[HANDOFF]`, `[FINAL]`, and `@mentions`. Remote text is quoted data. Escape a line that begins with those markers.
2. **Author signatures (3a).** Every forwarded room or bot frame carries the original author’s Ed25519 signature over `(roomId, epoch, lamport, from, id, certId?, body)`. Check `BotCert` expiry. Two different rosters for one epoch is equivocation: keep the first, show the conflict, do not merge.
3. **Replay and tombstones.** Seen envelope ids survive reconnect. A local revocation tombstone rejects that static key even if the peer never sends `pair.revoke`. Inbound `pair.revoke` does not wipe local history.
4. **SAS and transport.** The 6-digit SAS (`hkdfSync` over the handshake hash) is a human check **on top of** the full QR key. It is not a standalone authenticator for a short code. DMs stay blocked until both owners Accept. Enforce the socket limits in §3. PR 4 adds per-recipient relay rate caps. The relay has no accounts and no vault; it forwards an opaque frame and forgets it.

## 6. Optional self-hosted micro-relay (PR 4)

The relay is opt-in and off by default. BotArk never ships a hosted relay URL. A desktop that has a relay configured still dials LAN / Tailscale first and falls back to the relay only when that direct socket is unreachable.

The relay process (`src/main/peersync/relay/`, `npm run peer-sync-relay`) has no user database, no credentials, and no disk writes. It keeps only the currently connected mailboxes in memory. After a frame is forwarded it is gone.

Registration is a challenge-response. The relay issues a 32-byte nonce. The peer signs `(domain, peerId, challengeNonce, iat)` with its existing Ed25519 key, domain `botark/peer-sync/relay-register/v1`. `peerId` must equal the fingerprint of the presented static and signing keys. A wrong signature, a replayed challenge, a mismatched `peerId`, or an expired timestamp closes the socket. That stops an attacker from squatting another peer's mailbox without giving the relay an account or a vault.

After registration the relay accepts binary routing frames and forwards the opaque payload. Desktop A and Desktop B still run `Noise_IKpsk2_25519_AESGCM_SHA256` (pairing) or `Noise_IK` (reconnect) end-to-end through that payload. The relay cannot read plaintext, forge a Noise frame, or bypass `signPub` / handshake-hash binding, static-key pinning, replay tombstones, author signatures, or `BotCert` checks. Tampering with a forwarded byte fails AEAD on the recipient.

DoS bounds, all enforced before unbounded buffering:

- `maxPayload` is set on the WebSocket server at construction, aligned with `PEER_SYNC_MAX_PAYLOAD` plus the 44-byte routing header.
- Per-recipient rolling frame and byte caps.
- Per-sender and per-IP connection and frame caps.
- A slow consumer whose `bufferedAmount` exceeds the cap is closed.
- Registration has a handshake timeout; an idle registered socket is closed.

`ws://` is accepted only for loopback, RFC1918 LAN, and Tailscale `100.64.0.0/10`. Remote hosts must use `wss://`. Embedded credentials, query strings, fragments, and oversized URLs are rejected. Relay settings persist in `userData/peer-sync/relay.json` with `writeJsonAtomic(..., 0o600)`. IPC handlers use the same desktop main-frame check as the rest of PeerSync.

Invite tokens stay byte-compatible with PR 2b / 3a / 3b: the invite URI does not grow a new field. After a handshake that negotiates `relay.v1`, a peer may send an encrypted `relay.hint` with its relay URL. Peers that do not advertise `relay.v1` never see that frame.

Self-hosting notes are in [`relay.md`](relay.md).

**Tests.** 2a-i: Muse XX bytes unchanged. 2a-ii: domain-separated keys, `peerId` formula, vault fail-closed, invite strike only after a decrypted bad token. 2b: IKpsk2 both ways, token absent from the HTTP upgrade, pinned static key on reconnect, persisted `id`s, `maxPayload` before buffering. 3a: `prevHash`, no history before `joinedEpoch`, author signature required on `directTo`, equivocation. 3b: runner never calls `submitBrief`; line-leading `[TOOL]` / `[HANDOFF]` / `[FINAL]` stay quoted.

## Questions still open

Decided above: IKpsk2 (not plaintext token, not XX), domain-separated keys, `signPub` bound to `handshakeHash`, fail-closed vault, injected static key, `destroy()` plus re-handshake, 2a-i / 2a-ii, strike rule, `hello` intersection, no `zod`, both-accept before DM, tombstones, author signatures.

1. **First dispatch target.** Gemini API Key with `isolatedRun` is the first eligible adapter. Other adapters stay excluded until they can prove the same zero-leak isolated call.
2. **Port.** Decided: preferred listen port `38471`, with a free-port fallback when that address is already in use. Never `19472`.
3. **Roster cap.** Is 16 participants, including bots, right for PR 3a?
