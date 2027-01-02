/** Types shared by the Fo (Wajo) adapter, preload bridge and main-process client. */

/** `ask_fo` waits server-side up to ~45s; allow headroom for connect and proxy. */
export const FO_ASK_TIMEOUT_MS = 75_000
/** Server-side wait requested per `get_fo_reply` poll (Wajo caps this at 40s). */
export const FO_POLL_WAIT_SECONDS = 40
/** Fo turns can involve phone calls; allow a long overall wait after `ask_fo`. */
export const FO_REPLY_DEADLINE_MS = 15 * 60_000
/** Minimum client-side spacing between polls when the server returns immediately. */
export const FO_MIN_POLL_INTERVAL_MS = 1_000
/** Bounded exponential backoff for 429 / 5xx / transient poll failures. */
export const FO_POLL_BACKOFF_BASE_MS = 2_000
export const FO_POLL_BACKOFF_MAX_MS = 30_000
export const FO_MAX_CONSECUTIVE_POLL_FAILURES = 5
/**
 * Store-side hard timeout for Fo sends. It must outlast the adapter's own
 * `ask_fo` + polling deadline so the adapter's terminal outcome always wins.
 */
export const FO_SEND_HARD_TIMEOUT_MS = FO_ASK_TIMEOUT_MS + FO_REPLY_DEADLINE_MS + 45_000

/**
 * App-owned Fo error strings (English i18n keys). Main and the adapter emit
 * these verbatim; `desktopNotice` translates exact matches in every locale.
 */
export const FO_ERROR_KEY_REJECTED = 'Fo rejected the API key (check the Wajo key and OG Fo plan)'
export const FO_ERROR_KEY_INVALID = 'Wajo API key must start with wak_'
export const FO_ERROR_NOT_CONFIGURED = 'Fo account not configured'
export const FO_ERROR_TASK_FAILED = 'Fo could not complete the task'
export const FO_ERROR_TOOL = 'Fo reported an MCP tool error'
export const FO_ERROR_RATE_LIMITED = 'Fo is rate limiting requests. Try again shortly.'
export const FO_ERROR_UNAVAILABLE = 'Fo is temporarily unavailable. Try again shortly.'
export const FO_ERROR_REQUEST_FAILED = 'Fo could not process the request. Try again.'
export const FO_ERROR_STOPPED_WAITING = 'Stopped waiting. Fo may still be working in Wajo.'
export const FO_ERROR_BRIDGE_UNAVAILABLE = 'Fo bridge unavailable (Electron main required)'

export const FO_ERROR_KEYS: readonly string[] = [
  FO_ERROR_KEY_REJECTED,
  FO_ERROR_KEY_INVALID,
  FO_ERROR_NOT_CONFIGURED,
  FO_ERROR_TASK_FAILED,
  FO_ERROR_TOOL,
  FO_ERROR_RATE_LIMITED,
  FO_ERROR_UNAVAILABLE,
  FO_ERROR_REQUEST_FAILED,
  FO_ERROR_STOPPED_WAITING,
  FO_ERROR_BRIDGE_UNAVAILABLE
]

export interface FoAuthStatus {
  accountId: string
  signedIn: boolean
  displayName?: string
  handle?: string
  detail?: string
  /** Last Fo conversation used by this account, to continue the thread. */
  conversationId?: string
}

export interface FoConfigureRequest {
  accountId: string
  /** Wajo API key (`wak_…`). Sent once to Main and stored in the encrypted vault. */
  apiKey: string
  displayName?: string
}

export interface FoAskRequest {
  accountId: string
  text: string
  /** Continue an existing Fo conversation; omit to reuse the account's last one. */
  conversationId?: string
  /** Start a fresh Fo conversation instead of continuing. */
  newConversation?: boolean
}

export type FoTurnStatus = 'working' | 'complete' | 'failed'

export type FoAskResult =
  | {
      ok: true
      status: FoTurnStatus
      conversationId?: string
      /** Final reply text when complete; one-line progress while working. */
      reply?: string
    }
  | { ok: false; status: number; message: string }

export interface FoReplyRequest {
  accountId: string
  conversationId?: string
  /** Server-side wait, 0-40 seconds. */
  waitSeconds?: number
}
