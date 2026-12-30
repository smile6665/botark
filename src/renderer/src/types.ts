import type {
  AttachmentMeta,
  ConnectionStatus,
  PlatformAccount,
  PlatformId
} from '@adapters/types'

/** A platform account as tracked by BotHub (accounts can back several bots). */
export interface BotAccount extends PlatformAccount {
  status: ConnectionStatus
  /** Batch import fingerprint of the login email (see museImportKey). */
  importKey?: string
  /** Human-readable reason for the current status (e.g. an error). */
  statusDetail?: string
  /** True while a connect/disconnect request is in flight. */
  pending?: boolean
  /** Unread bot replies attributed to this account (cleared when selected). */
  unread?: number
  /** Optional user label shown instead of the raw handle. */
  label?: string
}

export interface BotGroup {
  id: string
  name: string
}

export interface MemoryItem {
  id: string
  text: string
  createdAt: number
}

/** The unit of BotHub: one assistant persona, backed by one or more accounts. */
export interface Bot {
  id: string
  name: string
  /** True once the user renamed this bot; platform roster sync must not rename it back. */
  nameLocked?: boolean
  emoji: string
  /** Optional photo (data URL); replaces the animated bot character. */
  avatar?: string
  avatarMode?: 'muse' | 'still' | 'character' | 'photo'
  /** Grok Bot-style animated character shape (`blob`, `squircle`, `sparkle`, …). */
  avatarShape?: string
  /** Grok Bot-style animated character color (`blue`, `violet`, `green`, …). */
  avatarColor?: string
  description: string
  platformId: PlatformId
  groupId: string
  accountIds: string[]
  /** Account used for new messages. Always one of `accountIds`. */
  activeAccountId: string
  /** Active Muse thread / session id (`session_id`). */
  activeSessionId?: string
  hermesSessionKey?: string
  /** Grok Bot agent UUID to talk to (optional; defaults to first agent). */
  selectedAgentId?: string
  memory: MemoryItem[]
  notes: string
  createdAt: number
  unread: number
  /** Local-only: shown in the sidebar Pinned row. */
  pinned?: boolean
  /** Platform-side group chat / room (e.g. Grok room, DS Bot room); listed under Group chats instead of Workspace. */
  isGroup?: boolean
}

export type MessageRole = 'user' | 'bot'
/** `no-reply`: the platform accepted the message but no answer was seen. */
/** `accepted`: the platform took the message and the reply is still coming. */
/** `superseded`: a newer message replaced this pending turn; not a send failure. */
export type MessageDelivery = 'sending' | 'accepted' | 'sent' | 'failed' | 'no-reply' | 'superseded'

export interface ChatToolCall {
  id: string
  name: string
  toolType?: string
  status: 'running' | 'completed' | 'errored'
  summary?: string
}

/** Inbound image/file part from Muse transcript / resources (path may be VM-local). */
export interface ChatMediaPart {
  kind: 'image' | 'file'
  path: string
  name?: string
  imageId?: string
  mimeType?: string
}

export type ChatRichWidget =
  | import('@shared/gemini').GeminiSearchWidget
  | import('@shared/geminiWebMarkup').GeminiWebFollowUpsWidget
  | {
      kind: 'shopping_results' | 'shopping_results_v2'
      widgetId: string
      products: Array<{ name: string; url?: string; imageUrl?: string; price?: string; retailer?: string }>
    }
  | {
      kind: 'shopping_cart'
      widgetId: string
      retailerName?: string
      subtotal?: string
      items: Array<{ id: string; name: string; quantity: number; imageUrl?: string; linePrice?: string }>
    }
  | {
      kind: 'local_map'
      widgetId: string
      html?: string
      places: Array<{ id: string; name: string; latitude: number; longitude: number; category?: string }>
    }
  | {
      kind: 'marketplace_map'
      widgetId: string
      listings: Array<{
        id: string
        name: string
        url?: string
        price?: string
        imageUrl?: string
        latitude?: number
        longitude?: number
      }>
    }
  | { kind: 'html'; widgetId: string; html: string; downloadable?: boolean }
  | { kind: 'slides'; widgetId: string; label: string; path?: string; slug: string }
  | {
      kind: 'image_options'
      widgetId: string
      images: Array<{ path: string; imageId?: string }>
      multiSelect?: boolean
      selectedPath?: string | null
      selectedIndices?: number[]
      baseVersion: number
    }
  | {
      kind: 'text_with_button'
      widgetId: string
      text: string
      buttons: Array<{ label: string; actionText?: string; url?: string; command?: string }>
    }
  | {
      kind: 'generic_list'
      widgetId: string
      title?: string
      items: Array<{ id: string; title: string; subtitle?: string; sendText?: string; url?: string }>
    }
  | {
      kind: 'voice_options'
      widgetId: string
      voices: Array<{ id: string; name: string; description?: string; selected?: boolean }>
    }
  | {
      kind: 'markdown'
      widgetId: string
      title?: string
      markdown: string
      path?: string
    }
  | {
      kind: 'hotel_results'
      widgetId: string
      hotels: Array<{ name: string; price?: string; rating?: string; url?: string; imageUrl?: string; location?: string }>
    }
  | {
      kind: 'idea_cards'
      widgetId: string
      cards: Array<{ id: string; title: string; subtitle?: string; prompt?: string }>
    }
  | {
      kind: 'grok_form'
      widgetId: string
      formKind: 'user-form' | 'secret-request' | 'messaging-card'
      entryId: string
      cardVersion?: number
      title?: string
      subtitle?: string
      fields: Array<{
        id: string
        label: string
        type?: string
        required?: boolean
        placeholder?: string
        secret?: boolean
        options?: Array<{ id: string; label: string }>
      }>
      submitted?: boolean
    }
  | {
      kind: 'session_card'
      widgetId: string
      cardType: 'browser' | 'computer' | 'vault'
      title: string
      subtitle?: string
      status?: string
      url?: string
      taskId?: string
      previewSha256?: string
      actionLabel?: string
    }

export interface ChatOptionWidget {
  kind: 'option'
  widgetId: string
  options: string[]
  optionValues?: string[]
  entryId?: string
  cardVersion?: number
  widgetSource?: 'muse' | 'grok-widget' | 'grok-card'
  buttonStyle: 'dotted_lines' | 'center_aligned_filled'
  customInputPlaceholder?: string
  selectedText?: string | null
  baseVersion: number
}

export interface ChatReplyTarget {
  messageId: string
  entryId: string
  quote: string
  role: MessageRole
}

export interface ChatMessage {
  id: string
  botId: string
  /** Account that sent (user) or received the reply (bot). */
  accountId: string
  /** Optional Grok agentId scoping this message when multiple agents share one bot/account. */
  agentId?: string
  /** Optional cloud sessionId scoping this message (e.g. Gemini Web) across session switches. */
  sessionId?: string
  role: MessageRole
  text: string
  createdAt: number
  delivery?: MessageDelivery
  /** A later, unrelated reply cannot confirm this message. */
  deliveryUnconfirmed?: boolean
  error?: string
  /** Platform id of the quoted message when replying to a specific bubble. */
  replyToId?: string
  /** Quoted text snippet displayed above the user's reply. */
  replyQuote?: string
  attachments?: AttachmentMeta[]
  /** Muse option chips (onboarding name picker, etc.). */
  widgets?: ChatOptionWidget[]
  /** Read-only shopping/maps/html/slides or interactive Grok form widgets. */
  richWidgets?: ChatRichWidget[]
  /** Live / completed tool calls for this assistant turn. */
  tools?: ChatToolCall[]
  /** Inbound image/file parts (not the same as user AttachmentMeta). */
  media?: ChatMediaPart[]
  /** Local schedule ID when this user message was sent by a scheduled automation. */
  scheduleId?: string
}

export interface BotActivity {
  code: string
  text: string | null
  emoji: string | null
  busy: boolean
  subagents?: number
  ctaLabel?: string
}

/** An account row in the add-bot / add-account forms. */
export interface AccountDraft {
  /** Stable key for list rendering. */
  key: string
  /** Set when reusing an existing signed-in session from the adapter. */
  accountId?: string
  displayName: string
  handle: string
  importKey?: string
}

export type GroupChoice = { kind: 'existing'; groupId: string } | { kind: 'new'; name: string }

export interface NewBotInput {
  /** Pre-assigned id (the login flow needs it before the bot exists). */
  id?: string
  platformId: PlatformId
  name: string
  avatar?: string
  avatarShape?: string
  avatarColor?: string
  selectedAgentId?: string
  emoji?: string
  description?: string
  /** Local notes (template starter brief). */
  notes?: string
  /** Defaults to the selected bot's group, then the first group. */
  group?: GroupChoice
  accounts: AccountDraft[]
  /** Batch import: add without selecting the bot or closing the add-bot dialog. */
  background?: boolean
}
