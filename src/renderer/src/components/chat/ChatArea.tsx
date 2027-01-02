import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { HarkBrowserCard } from '../hark/HarkBrowserCard'
import { MuseBrowserCard } from '../muse/MuseBrowserCard'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { AttachmentMeta, PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import {
  OUTBOX_MAX_ATTACHMENTS,
  OUTBOX_MAX_ATTACHMENT_APPROX_MB,
  checkOutboxAttachmentLimits,
  validateOutboxEnqueueDraft
} from '@shared/outbox'
import { ArkDrawerToggleSvg } from '@/components/ui/ArkGlyphs'
import { BotOutboxPanel } from '@/components/outbox/OutboxPanel'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { getPlatformInspector } from '@/components/info/platformInspector'
const OnboardingStage = lazy(() =>
  import('@/components/onboarding/OnboardingGuide').then(({ OnboardingStage }) => ({ default: OnboardingStage }))
)
import { getBotAccounts } from '@/lib/selectors'
import { cn } from '@/lib/cn'
import { shortcutLabel } from '@/lib/shortcuts'
import { formatMuseNewSessionError, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { visibleGeminiWebMessages } from '@/store/historyNormalizers'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { ChatHeader } from './ChatHeader'
import { Composer } from './Composer'
import { createComposerDraftStore, type ComposerDraftStore } from './composerDraftStore'
import { TranscriptSearchBar } from './TranscriptSearchBar'
import { focusChatMessage, MessageList } from './MessageList'
import { WebSessionPane } from './WebSessionPane'
import { DocumentCanvasPane } from './NativeDocumentDialog'
import { ShareConversationDialog } from './ShareConversationDialog'
import { t } from '@/lib/i18n'
import { ChatApprovals } from './ApprovalCard'
import { useWindowControlsEnd } from '@/components/layout/windowControls'

const NO_MESSAGES: ChatMessage[] = []
const NO_ACCOUNTS: BotAccount[] = []
const ChatComposer = memo(Composer)
const ChatWebSession = memo(WebSessionPane)
const MUSE_BROWSER_HINT = /浏览器|云电脑|(?:^|[_\W])(?:browser|computer|open[_ ]url|navigate|screenshot)(?=$|[_\W])/i

const STARTERS = [
  t('What can you help me with?'),
  t('Draft a short status update for the team'),
  t('Brainstorm five names for a side project')
]

const STARTER_TAGS = ['explore', 'draft', 'ideate'] as const

const PLATFORM_LOGIN_LABELS: Record<PlatformId, string> = {
  'meta-muse': '使用 Muse 登录',
  grok: '使用 Grok Bot 登录',
  hark: '使用 Hark 登录',
  dot: '使用 ChatGPT Dot 登录',
  gemini: '配置 Gemini API Key 连接',
  qwen: '配置 Qwen API Key 连接',
  doubao: '配置 Doubao API Key 连接',
  'gemini-web': '登录 Gemini 网页版',
  hermes: '配置 Hermes 连接',
  antigravity: '使用 Antigravity 登录',
  cue: '使用 Cue 登录',
  'ds-bot': '配置 DS Bot 连接',
  orca: '配置 Orca 连接',
  today: '使用 Today 登录',
  fo: 'Connect Fo'
}

function ConversationIntro({
  bot,
  canSend,
  needsPlatformLogin,
  onPick,
  onPlatformLogin,
  onOpenInspector
}: {
  bot: Bot
  canSend: boolean
  needsPlatformLogin: boolean
  onPick: (text: string) => void
  onPlatformLogin?: () => void
  onOpenInspector?: () => void
}) {
  useDesktopLocale()
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')

  if (isClaude) {
    const statusLabel = needsPlatformLogin
      ? t('Sign in required')
      : bot.platformId === 'gemini-web' && !bot.activeSessionId
        ? t('Session ready · sync on send')
        : t('Session ready')
    const subtitleText =
      bot.platformId === 'gemini-web' && !bot.activeSessionId && !needsPlatformLogin
        ? t('New conversation, syncs after sending · Type / for slash commands')
        : t('Type / for slash commands')
    const [subBefore, subAfter] = subtitleText.split('/')
    return (
      <div className="flex min-h-0 flex-1 animate-veil-in flex-col overflow-y-auto px-4 py-4 sm:px-8 sm:py-6">
        <div className="cc-welcome-box mx-auto my-auto flex w-full max-w-[680px] flex-col items-center rounded-2xl p-5 text-center sm:p-7">
          <div className="mb-3.5 flex items-center gap-2 rounded-full border border-line bg-surface px-2.5 py-1 font-mono text-[11px] text-ink-secondary">
            <span
              aria-hidden
              className={cn('size-2 rounded-full', needsPlatformLogin ? 'bg-status-attention' : 'bg-status-online')}
            />
            <span>{statusLabel}</span>
          </div>

          <div className="mb-3.5 flex size-16 items-center justify-center rounded-2xl border border-line bg-surface shadow-card">
            <BotAvatar
              emoji={bot.emoji}
              seed={bot.id}
              avatar={bot.avatar}
              avatarShape={bot.avatarShape}
              avatarColor={bot.avatarColor}
              platformId={bot.platformId}
              followPointer
              size="md"
              className="scale-[1.28]"
            />
          </div>

          <h2 className="font-serif-editorial mb-1.5 text-[30px] leading-tight font-medium tracking-tight text-ink sm:text-[32px]">
            {bot.name}
          </h2>
          <p className="mb-5 font-mono text-[12px] text-ink-muted sm:text-[12.5px]">
            {subAfter !== undefined ? (
              <>
                {subBefore}
                <span className="font-semibold text-accent-600">/</span>
                {subAfter}
              </>
            ) : (
              subtitleText
            )}
          </p>

          {needsPlatformLogin && onPlatformLogin ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" size="lg" className="rounded-xl" onClick={onPlatformLogin}>
                {desktopNotice(t(PLATFORM_LOGIN_LABELS[bot.platformId]))}
              </Button>
              {bot.platformId !== 'meta-muse' && onOpenInspector && (
                <Button variant="secondary" size="lg" className="rounded-xl border border-line" onClick={onOpenInspector}>
                  <ArkDrawerToggleSvg side="right" className="size-4" />
                  {t('Import token in right panel')}
                </Button>
              )}
            </div>
          ) : (
            <div className="grid w-full grid-cols-1 gap-2.5 text-left sm:grid-cols-3">
              {STARTERS.map((starter, idx) => (
                <button
                  key={starter}
                  type="button"
                  disabled={!canSend}
                  onClick={() => onPick(starter)}
                  className="group press flex flex-col justify-between gap-2 rounded-xl border border-line bg-surface p-3 text-left transition-colors hover:bg-surface-hover disabled:pointer-events-none disabled:opacity-45"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-accent-600">&gt; {STARTER_TAGS[idx] ?? 'ask'}</span>
                    <ArrowUpRight className="size-3.5 text-ink-muted transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" aria-hidden />
                  </div>
                  <span className="text-[12.5px] leading-snug text-ink">{starter}</span>
                </button>
              ))}
            </div>
          )}

          <div className="mt-5 flex w-full flex-wrap items-center justify-center gap-x-4 gap-y-1.5 border-t border-line pt-4 font-mono text-[11px] text-ink-muted">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-surface px-1.5 py-0.5 text-[10.5px]">/</kbd>
              <span>{t('Slash commands')}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-surface px-1.5 py-0.5 text-[10.5px]">Enter</kbd>
              <span>{t('Press Enter to send')}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-surface px-1.5 py-0.5 text-[10.5px]">{shortcutLabel('K')}</kbd>
              <span>{t('Search')}</span>
            </span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 animate-veil-in flex-col items-center justify-center gap-5 px-8 pb-6 text-center">
      <div className="flex flex-col items-center gap-3">
        <BotAvatar
          emoji={bot.emoji}
          seed={bot.id}
          avatar={bot.avatar}
          avatarShape={bot.avatarShape}
          avatarColor={bot.avatarColor}
          platformId={bot.platformId}
          followPointer
          size="lg"
        />
        <h2 className="text-[17px] leading-6 font-medium tracking-tight text-ink">{bot.name}</h2>
        {bot.platformId === 'gemini-web' && !bot.activeSessionId && !needsPlatformLogin && (
          <p className="text-[12.5px] text-ink-muted">
            {desktopCopy('新对话，发送后同步', 'New conversation, syncs after sending')}
          </p>
        )}
      </div>
      {needsPlatformLogin && onPlatformLogin ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="primary" size="lg" onClick={onPlatformLogin}>
            {desktopNotice(t(PLATFORM_LOGIN_LABELS[bot.platformId]))}
          </Button>
          {bot.platformId !== 'meta-muse' && onOpenInspector && (
            <Button variant="secondary" size="lg" onClick={onOpenInspector}>
              <ArkDrawerToggleSvg side="right" className="size-4" />
              {t('Import token in right panel')}
            </Button>
          )}
        </div>
      ) : (
        <div className="flex max-w-xl flex-wrap justify-center gap-2">
          {STARTERS.map((starter) => (
            <Button key={starter} size="sm" disabled={!canSend} onClick={() => onPick(starter)} className="h-8 text-[13px] font-normal">
              {starter}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ChatArea() {
  const windowControlsEnd = useWindowControlsEnd()
  useDesktopLocale()
  const bot = useBotStore((s) => s.bots.find((b) => b.id === s.selectedBotId))
  const sessionError = useBotStore((s) => s.selectedBotId ? s.hermesSessionErrors[s.selectedBotId] : undefined)
  const chatActionError = useBotStore((s) => s.selectedBotId ? s.chatActionErrors[s.selectedBotId] : undefined)
  const museNewSessionError = useBotStore((s) => s.selectedBotId ? s.museNewSessionErrors[s.selectedBotId] : undefined)
  const accounts = useBotStore(useShallow((s) => bot ? getBotAccounts(bot, s.accounts) : NO_ACCOUNTS))
  const transcript = useBotStore((s) => (s.selectedBotId ? s.messages[s.selectedBotId] : undefined) ?? NO_MESSAGES)
  const messages = useMemo(
    () => bot?.platformId === 'gemini-web' ? visibleGeminiWebMessages(transcript) : transcript,
    [bot?.platformId, transcript]
  )
  const typing = useBotStore((s) => (s.selectedBotId ? s.typing[s.selectedBotId] === true : false))
  const activity = useBotStore((s) => (bot ? s.activity[bot.activeAccountId] : undefined))
  const sendMessage = useBotStore((s) => s.sendMessage)
  const retryMessage = useBotStore((s) => s.retryMessage)
  const cancelGeneration = useBotStore((s) => s.cancelGeneration)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const openMuseLogin = useBotStore((s) => s.openMuseLogin)
  const openGrokLogin = useBotStore((s) => s.openGrokLogin)
  const openHarkLogin = useBotStore((s) => s.openHarkLogin)
  const openDotLogin = useBotStore((s) => s.openDotLogin)
  const openAntigravityLogin = useBotStore((s) => s.openAntigravityLogin)
  const openCueLogin = useBotStore((s) => s.openCueLogin)
  const webSessionOpen = useBotStore((s) => s.webSessionOpen)
  const hasBots = useBotStore((s) => s.bots.length > 0)
  const infoPanelOpen = useBotStore((s) => s.infoPanelOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const activeDocument = useBotStore((s) => s.activeDocument)
  const setActiveDocument = useBotStore((s) => s.setActiveDocument)
  const hasPendingDsBotSecrets = useDsBotSecretsStore((s) => {
    if (bot?.platformId !== 'ds-bot' || !bot.activeAccountId || (bot.selectedAgentId ?? '').startsWith('room:')) return false
    const view = s.byAccount[bot.activeAccountId]
    return Boolean(
      view?.requests.some(
        (r) => r.status === 'pending' && r.roomId === undefined && (!bot.selectedAgentId || r.agentId === bot.selectedAgentId)
      )
    )
  })

  const activeAccount = accounts.find((account) => account.id === bot?.activeAccountId)
  const botId = bot?.id
  const allBots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const composerDraftsRef = useRef<ComposerDraftStore | null>(null)
  if (!composerDraftsRef.current) composerDraftsRef.current = createComposerDraftStore()
  const composerDrafts = composerDraftsRef.current

  useEffect(() => {
    composerDrafts.prune({
      botIds: new Set(allBots.map((b) => b.id)),
      accountIds: new Set(Object.keys(allAccounts))
    })
  }, [allBots, allAccounts, composerDrafts])

  const onSend = useCallback(
    (text: string, attachments: AttachmentMeta[] = []) => {
      if (botId) void sendMessage(botId, text, attachments)
    },
    [botId, sendMessage]
  )
  const onQueue = useCallback(
    async (text: string, attachments: AttachmentMeta[] = []): Promise<{ ok: boolean; error?: string }> => {
      const state = useBotStore.getState()
      const current = botId ? state.bots.find((b) => b.id === botId) : undefined
      if (!current || (!text.trim() && attachments.length === 0)) return { ok: false }
      const violation = checkOutboxAttachmentLimits(attachments)
      if (violation === 'count') {
        return {
          ok: false,
          error: t(
            'Queued follow-ups support up to {max} attachments. Remove some attachments or send directly when online.',
            { max: OUTBOX_MAX_ATTACHMENTS }
          )
        }
      }
      if (violation === 'size') {
        return {
          ok: false,
          error: t(
            'Attachments are too large to queue (max {maxMb} MB total). Send directly when online or attach smaller files.',
            { maxMb: OUTBOX_MAX_ATTACHMENT_APPROX_MB }
          )
        }
      }
      const replyTarget = state.replyingTo[current.id]
      const validated = validateOutboxEnqueueDraft({
        id: createId('out'),
        target: {
          kind: 'bot',
          botId: current.id,
          accountId: current.activeAccountId,
          ...(current.activeSessionId ? { sessionId: current.activeSessionId } : {}),
          ...(current.selectedAgentId ? { agentId: current.selectedAgentId } : {}),
          ...(current.hermesSessionKey ? { hermesSessionKey: current.hermesSessionKey } : {})
        },
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(replyTarget ? { replyToId: replyTarget.entryId, replyQuote: replyTarget.quote } : {})
      })
      if (!validated.ok) {
        return { ok: false, error: t('Could not queue follow-up: {reason}', { reason: validated.error }) }
      }
      try {
        await useOutboxStore
          .getState()
          .enqueue(validated.value, { draftEpoch: state.getConversationEpoch(current.id) })
        useBotStore.getState().setReplyTarget(current.id, null)
        return { ok: true }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return { ok: false, error: t('Could not queue follow-up: {reason}', { reason }) }
      }
    },
    [botId]
  )
  const onRetry = useCallback(
    (messageId: string) => {
      if (botId) void retryMessage(botId, messageId)
    },
    [botId, retryMessage]
  )
  const startNewMuseSession = useBotStore((s) => s.startNewMuseSession)
  const [retryingNewSession, setRetryingNewSession] = useState(false)
  const onRetryNewSession = useCallback(() => {
    if (!botId) return
    setRetryingNewSession(true)
    void startNewMuseSession(botId).finally(() => setRetryingNewSession(false))
  }, [botId, startNewMuseSession])
  const onCancel = useCallback(() => {
    if (botId) void cancelGeneration(botId).catch((error: unknown) => console.error('[bothub] Could not stop generation', error))
  }, [botId, cancelGeneration])
  const onConnect = useCallback((accountId: string) => void connectAccount(accountId), [connectAccount])
  const onMuseLogin = useCallback((accountId: string) => void openMuseLogin(accountId), [openMuseLogin])
  const onGrokLogin = useCallback((accountId: string) => void openGrokLogin(accountId), [openGrokLogin])
  const onHarkLogin = useCallback((accountId: string) => void openHarkLogin(accountId), [openHarkLogin])
  const onDotLogin = useCallback((accountId: string) => void openDotLogin(accountId), [openDotLogin])
  const onAntigravityLogin = useCallback(
    (accountId: string) => void openAntigravityLogin(accountId),
    [openAntigravityLogin]
  )
  const onCueLogin = useCallback(
    (accountId: string) => void openCueLogin(accountId, false),
    [openCueLogin]
  )

  if (!bot) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className={cn('drag-region h-[52px] shrink-0', windowControlsEnd && 'window-controls-end')} />
        {hasBots ? (
          <div className="flex flex-1 animate-veil-in flex-col items-center justify-center gap-4 pb-[52px]">
            <p className="text-[13px] text-ink-muted">{t('Select a bot')}</p>
          </div>
        ) : (
          <Suspense fallback={null}>
            <OnboardingStage />
          </Suspense>
        )}
      </div>
    )
  }

  // Signed-out accounts on all 4 platforms offer direct partition login; errors and approvals surface as themselves.
  const needsPlatformLogin = !!activeAccount && activeAccount.status === 'offline'

  const triggerActiveAccountLogin = () => {
    if (!activeAccount) return
    switch (bot.platformId) {
      case 'meta-muse':
        return onMuseLogin(activeAccount.id)
      case 'grok':
        return onGrokLogin(activeAccount.id)
      case 'hark':
        return onHarkLogin(activeAccount.id)
      case 'dot':
        return onDotLogin(activeAccount.id)
      case 'gemini':
        useBotStore.getState().setSettingsOpen(true, 'gemini-accounts')
        return
      case 'qwen':
        useBotStore.getState().setSettingsOpen(true, 'qwen-accounts')
        return
      case 'doubao':
        useBotStore.getState().setSettingsOpen(true, 'doubao-accounts')
        return
      case 'hermes':
        useBotStore.getState().setSettingsOpen(true, 'hermes-accounts')
        return
      case 'antigravity':
        return onAntigravityLogin(activeAccount.id)
      case 'gemini-web':
        return useBotStore.getState().openGeminiWebLogin(activeAccount.id)
      case 'cue':
        return onCueLogin(activeAccount.id)
      case 'ds-bot':
        useBotStore.getState().setSettingsOpen(true, 'ds-bot-accounts')
        return
      case 'orca':
        useBotStore.getState().setSettingsOpen(true, 'orca-accounts')
        return
      case 'today':
        useBotStore.getState().setSettingsOpen(true, 'today-accounts')
        return
      case 'fo':
        useBotStore.getState().setSettingsOpen(true, 'fo-accounts')
        return
    }
  }

  const canSend =
    activeAccount?.status === 'online' ||
    activeAccount?.status === 'busy' ||
    activeAccount?.status === 'attention'
  const showWebSession =
    webSessionOpen && !!activeAccount && getPlatformInspector(bot.platformId).supportsWebSession
  const conversationKey = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId, bot.hermesSessionKey, bot.selectedAgentId])
  const draftTarget = composerDrafts.resolveDraftTarget({ bot, messages, typing })
  const latestMuseReply = bot.platformId === 'meta-muse'
    ? messages.findLast((message) => message.role === 'bot' && message.accountId === activeAccount?.id)
    : undefined
  const latestMessage = messages.at(-1)
  const museBrowserHint = Boolean(latestMessage && latestMessage.accountId === activeAccount?.id && (
    latestMessage.richWidgets?.some((widget) => widget.kind === 'session_card' && widget.cardType !== 'vault') ||
    latestMessage.tools?.some((tool) => MUSE_BROWSER_HINT.test(`${tool.name} ${tool.toolType ?? ''}`)) ||
    MUSE_BROWSER_HINT.test(latestMessage.text)
  ))

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ChatHeader key={JSON.stringify([bot.id, bot.activeAccountId])} bot={bot} showTranscriptSearch={!showWebSession} />
        {sessionError && (
          <p role="alert" className="mx-6 my-2 text-[13px] text-status-error">
            {t('Could not start a new conversation. {reason}', { reason: sessionError })}
          </p>
        )}
        {chatActionError && (
          <div role="alert" className="mx-6 my-2 flex items-center justify-between gap-3 text-[13px] text-status-error">
            <p className="min-w-0 flex-1">
              {museNewSessionError
                ? formatMuseNewSessionError(museNewSessionError)
                : desktopNotice(chatActionError)}
            </p>
            {museNewSessionError && bot.platformId === 'meta-muse' && (
              <Button size="sm" variant="secondary" disabled={retryingNewSession} onClick={onRetryNewSession}>
                {t('Retry')}
              </Button>
            )}
            {bot.platformId === 'gemini-web' && bot.activeSessionId && chatActionError === '仅显示部分历史，可重试' && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void useBotStore.getState().switchGeminiWebSession(bot.id, bot.activeSessionId!)}
              >
                {t('Retry')}
              </Button>
            )}
          </div>
        )}
        {showWebSession && activeAccount ? (
          <ChatWebSession key={`${bot.id}:${activeAccount.id}`} bot={bot} account={activeAccount} />
        ) : (
          <>
            <TranscriptSearchBar key={conversationKey}
              conversationId={bot.id} messages={messages} focusMessage={focusChatMessage} />
            {bot.platformId === 'hark' && activeAccount && canSend && (
              <HarkBrowserCard key={JSON.stringify([activeAccount.id, bot.activeSessionId])}
                accountId={activeAccount.id} sessionId={bot.activeSessionId} />
            )}
            {bot.platformId === 'meta-muse' && activeAccount && canSend && (
              <MuseBrowserCard accountId={activeAccount.id} sessionId={bot.activeSessionId}
                replyId={latestMuseReply?.id} typing={typing} activeHint={museBrowserHint} />
            )}
            {messages.length === 0 && !typing && !hasPendingDsBotSecrets ? (
              <ConversationIntro
                bot={bot}
                canSend={canSend}
                needsPlatformLogin={needsPlatformLogin}
                onPick={(text) => onSend(text)}
                onPlatformLogin={activeAccount ? triggerActiveAccountLogin : undefined}
                onOpenInspector={() => {
                  if (!infoPanelOpen) toggleInfoPanel()
                }}
              />
            ) : (
              <MessageList bot={bot} messages={messages} accounts={accounts} typing={typing} onRetry={onRetry} />
            )}
            {(bot.platformId === 'meta-muse' || bot.platformId === 'grok') && activeAccount && (
              <ChatApprovals
                accountId={activeAccount.id}
                platformId={bot.platformId}
                agentId={bot.selectedAgentId}
              />
            )}
          </>
        )}
        <div className={showWebSession && activeAccount ? 'hidden' : 'contents'}>
          <BotOutboxPanel botId={bot.id} accountId={bot.activeAccountId} />
          <ChatComposer
            key={draftTarget.instanceKey}
            draftKey={draftTarget.draftKey}
            draftStore={composerDrafts}
            bot={bot}
            account={activeAccount}
            typing={typing}
            busy={typing || Boolean(activity?.busy) || activeAccount?.status === 'busy'}
            onSend={onSend}
            onQueue={onQueue}
            onCancel={onCancel}
            onConnect={onConnect}
            onMuseLogin={onMuseLogin}
            onGrokLogin={onGrokLogin}
            onHarkLogin={onHarkLogin}
            onDotLogin={onDotLogin}
            onAntigravityLogin={onAntigravityLogin}
            onCueLogin={onCueLogin}
            hideNotice={needsPlatformLogin && messages.length === 0 && !typing}
          />
        </div>
      </div>
      {activeDocument && !showWebSession && (
        <DocumentCanvasPane
          target={activeDocument}
          onClose={() => setActiveDocument(null)}
          onOpenNestedDoc={(next) => setActiveDocument(next)}
        />
      )}
      <ShareConversationDialog bot={bot} messages={messages} />
    </div>
  )
}
