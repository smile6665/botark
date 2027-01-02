import { createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StateId } from '@meowsora/bloub-react'
import { AgentAvatar } from '@/avatars/AgentAvatar'
import { avatarBudget } from '@/avatars/avatarBudget'
import { liveRunAvatarActivity, roomMemberAvatarState } from '@/avatars/avatarState'

/* ------------------------- Instrumentation ------------------------- */

let activeWebglContexts = 0
let peakWebglContexts = 0
let totalWebglContextsCreated = 0
const trackedContexts = new WeakSet<object>()

function trackContext(gl: object | null): void {
  if (!gl || trackedContexts.has(gl)) return
  trackedContexts.add(gl)
  activeWebglContexts++
  totalWebglContextsCreated++
  if (activeWebglContexts > peakWebglContexts) peakWebglContexts = activeWebglContexts
  const canvas = (gl as { canvas?: EventTarget }).canvas
  canvas?.addEventListener?.('webglcontextlost', () => {
    activeWebglContexts = Math.max(0, activeWebglContexts - 1)
  }, { once: true })
  const originalGetExtension = (gl as WebGL2RenderingContext).getExtension?.bind(gl)
  if (originalGetExtension) {
    ;(gl as WebGL2RenderingContext).getExtension = ((name: string) => {
      const ext = originalGetExtension(name)
      if (name === 'WEBGL_lose_context' && ext && typeof ext.loseContext === 'function') {
        const origLose = ext.loseContext.bind(ext)
        return {
          ...ext,
          loseContext: () => {
            const lost = (gl as WebGL2RenderingContext).isContextLost?.()
            origLose()
            if (!lost) activeWebglContexts = Math.max(0, activeWebglContexts - 1)
          }
        }
      }
      return ext
    }) as WebGL2RenderingContext['getExtension']
  }
}

for (const proto of [HTMLCanvasElement.prototype, OffscreenCanvas.prototype]) {
  const original = proto.getContext as (this: unknown, kind: string, attrs?: unknown) => unknown
  ;(proto as unknown as { getContext: unknown }).getContext = function patched(this: unknown, kind: string, attrs?: unknown) {
    const ctx = original.call(this, kind, attrs)
    if (kind === 'webgl2' || kind === 'webgl') trackContext(ctx as object | null)
    return ctx
  }
}

let outstandingRaf = 0
const origRaf = window.requestAnimationFrame.bind(window)
const origCancelRaf = window.cancelAnimationFrame.bind(window)
window.requestAnimationFrame = (cb: FrameRequestCallback) => {
  outstandingRaf++
  return origRaf((t) => {
    outstandingRaf = Math.max(0, outstandingRaf - 1)
    cb(t)
  })
}
window.cancelAnimationFrame = (id: number) => {
  outstandingRaf = Math.max(0, outstandingRaf - 1)
  origCancelRaf(id)
}

const visibilityListenerSet = new Set<EventListenerOrEventListenerObject>()
const origDocAdd = document.addEventListener.bind(document)
const origDocRemove = document.removeEventListener.bind(document)
document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
  if (type === 'visibilitychange' && listener) {
    visibilityListenerSet.add(listener)
    // Listeners registered with an AbortSignal are removed natively on abort without removeEventListener.
    const signal = typeof options === 'object' ? options.signal : undefined
    signal?.addEventListener('abort', () => visibilityListenerSet.delete(listener), { once: true })
  }
  origDocAdd(type, listener, options)
}) as typeof document.addEventListener
document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) => {
  if (type === 'visibilitychange' && listener) visibilityListenerSet.delete(listener)
  origDocRemove(type, listener, options)
}) as typeof document.removeEventListener

/* ------------------------- Surfaces ------------------------- */

const ROOM_MEMBERS: ReadonlyArray<{ id: string; platform: 'meta-muse' | 'grok' | 'dot' | 'qwen' | 'doubao' | 'orca'; state: StateId }> = [
  { id: 'muse-writer', platform: 'meta-muse', state: roomMemberAvatarState({ isSpeaker: true, hasLiveReply: false, isQueuedNext: false, roomPaused: false }) },
  { id: 'grok-research', platform: 'grok', state: roomMemberAvatarState({ isSpeaker: false, hasLiveReply: false, isQueuedNext: true, roomPaused: false }) },
  { id: 'dot-planner', platform: 'dot', state: 'think' },
  { id: 'qwen-coder', platform: 'qwen', state: 'work' },
  { id: 'doubao-review', platform: 'doubao', state: 'idle' },
  { id: 'orca-ops', platform: 'orca', state: roomMemberAvatarState({ isSpeaker: false, hasLiveReply: false, isQueuedNext: false, roomPaused: true }) }
]

const LIVE_RUN_PHASES = ['queued', 'connecting', 'streaming', 'waiting_tool', 'waiting_approval', 'retrying'] as const

function BenchSurfaces({ extraFocal = false }: { extraFocal?: boolean }) {
  return createElement(
    'div',
    { style: { display: 'flex', gap: 24, padding: 24, fontFamily: 'sans-serif' } },
    // 6-member Collaboration Room: 1 focal speaker stage + 5 member rows.
    createElement(
      'section',
      { 'data-surface': 'room' },
      createElement('h2', null, 'Room (6 members)'),
      createElement(AgentAvatar, {
        botId: ROOM_MEMBERS[0]!.id,
        platformId: ROOM_MEMBERS[0]!.platform,
        state: ROOM_MEMBERS[0]!.state,
        size: 64,
        focal: true,
        focalPriority: 'room-stage'
      }),
      ...ROOM_MEMBERS.map((m) =>
        createElement(AgentAvatar, { key: m.id, botId: m.id, platformId: m.platform, state: m.state, size: 28 })
      )
    ),
    // Live Runs: 6 rows; deliberately request focal on 2 rows to prove the global cap holds.
    createElement(
      'section',
      { 'data-surface': 'live-runs' },
      createElement('h2', null, 'Live Runs (6)'),
      ...LIVE_RUN_PHASES.map((phase, i) =>
        createElement(AgentAvatar, {
          key: phase,
          botId: `live-bot-${i}`,
          platformId: 'hermes',
          state: liveRunAvatarActivity(phase).state,
          size: 36,
          focal: extraFocal && i < 2,
          focalPriority: 'live-run-focus'
        })
      )
    ),
    // Decision Inbox: 3 pending cards; request focal on 2 to stress the budget.
    createElement(
      'section',
      { 'data-surface': 'decisions' },
      createElement('h2', null, 'Decision Inbox (3)'),
      ...[0, 1, 2].map((i) =>
        createElement(AgentAvatar, {
          key: i,
          botId: `decision-bot-${i}`,
          platformId: 'antigravity',
          state: 'listen',
          gesture: 'glance',
          gestureToken: i,
          size: 32,
          focal: extraFocal && i < 2,
          focalPriority: 'decision-card'
        })
      )
    )
  )
}

function LeakProbeHost() {
  const [cycle, setCycle] = useState(0)
  ;(window as unknown as { __setLeakCycle: (n: number) => void }).__setLeakCycle = setCycle
  if (cycle % 2 === 0) return null
  return createElement(BenchSurfaces, { extraFocal: true })
}

const host = document.getElementById('root')!
const mainRoot: Root = createRoot(host)
const leakHost = document.getElementById('leak')!
const leakRoot: Root = createRoot(leakHost)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function mountAll(extraFocal: boolean): Promise<void> {
  mainRoot.render(createElement(BenchSurfaces, { extraFocal }))
  await sleep(1500)
}

function stats() {
  return {
    documentHidden: document.hidden,
    activeWebglContexts,
    peakWebglContexts,
    totalWebglContextsCreated,
    webglAvatars: document.querySelectorAll('[data-avatar-mode="webgl"]').length,
    engineAvatars: document.querySelectorAll('[data-avatar-mode="engine"]').length,
    engineAnimating: document.querySelectorAll('[data-avatar-mode="engine"] [data-avatar-animating="true"]').length,
    totalAvatars: document.querySelectorAll('[data-agent-avatar]').length,
    canvases: document.querySelectorAll('canvas').length,
    outstandingRaf,
    visibilityListeners: visibilityListenerSet.size,
    budgetWebglSlots: avatarBudget.webglSlots.size,
    budgetEngineSlots: avatarBudget.engineSlots.size,
    tickerRunning: avatarBudget.ticker.running
  }
}

function resetPeaks(): void {
  peakWebglContexts = activeWebglContexts
}

async function leakProbe(cycles: number): Promise<{ before: ReturnType<typeof stats>; after: ReturnType<typeof stats> }> {
  mainRoot.unmount()
  await sleep(200)
  leakRoot.render(createElement(LeakProbeHost))
  await sleep(100)
  const before = stats()
  const setCycle = (window as unknown as { __setLeakCycle: (n: number) => void }).__setLeakCycle
  for (let i = 1; i <= cycles * 2; i++) {
    setCycle(i)
    // Let React commit + Bloub mount/destroy + lazy material promises settle.
    await sleep(60)
  }
  await sleep(400)
  return { before, after: stats() }
}

;(window as unknown as Record<string, unknown>).__avatarBench = { mountAll, stats, resetPeaks, leakProbe, sleep }
document.title = 'botark-avatar-bench-ready'
