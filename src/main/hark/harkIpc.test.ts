import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { HARK_CHANNELS } from '@shared/ipc'
import type { HarkRequest } from '../../adapters/hark/harkRequests'

const { handle, send, fetch } = vi.hoisted(() => ({ handle: vi.fn(), send: vi.fn(), fetch: vi.fn<typeof globalThis.fetch>() }))
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }] },
  ipcMain: { handle },
  session: { fromPartition: () => ({ fetch }) }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('../muse/accountProxy', () => ({ applyProxyToPartition: vi.fn(), loadAccountProxyUrl: vi.fn() }))
vi.mock('../webViewIpc', () => ({ reloadAccountWebViews: vi.fn() }))
vi.mock('./harkLogin', () => ({ onHarkLoginEvent: vi.fn() }))
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value?: unknown, opts?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) return reject(opts.signal.reason)
      const onAbort = () => {
        clearTimeout(timer)
        reject(opts?.signal?.reason)
      }
      const timer = setTimeout(() => {
        opts?.signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }, ms)
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
    })
}))

import { registerHarkIpc } from './harkIpc'

const renderer = (id: number) =>
  Object.assign(new EventEmitter(), { id, isDestroyed: () => false, mainFrame: { id: `main-${id}` }, send: vi.fn() })
const primaryRenderer = renderer(1)
const primaryWindow = { isDestroyed: () => false, webContents: primaryRenderer }
const primaryEvent = { sender: primaryRenderer, senderFrame: primaryRenderer.mainFrame }
registerHarkIpc(() => primaryWindow as never)
const handlersByChannel = new Map<string, (event: unknown, ...args: unknown[]) => unknown>(
  handle.mock.calls.map(([channel, fn]) => [channel as string, fn as (event: unknown, ...args: unknown[]) => unknown])
)
const handler = handlersByChannel.get(HARK_CHANNELS.rpc) as
  (event: { sender: ReturnType<typeof renderer>; senderFrame?: unknown }, request: HarkRequest) => Promise<unknown>
const accountId = 'account'
const replyWatch = { accountId, op: 'pollReply', botId: 'bot', conversationId: 'project', responseMessageId: 'expected', requestId: 'watch' } as const

afterEach(() => {
  vi.useRealTimers()
  fetch.mockReset()
  send.mockClear()
})

it('keeps the reply watch active when stopping a tool and publishes exactly one terminal stream event', async () => {
  fetch.mockReset()
  send.mockClear()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const cancelled = vi.fn()
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller }, cancel: cancelled })
  fetch.mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    .mockResolvedValueOnce(Response.json({ success: true }))
  const event = primaryEvent
  const pending = handler(event, replyWatch)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  await handler(event, { accountId, op: 'call', path: '/messages/stop-tool', body: { conversationId: 'project' } })
  expect(cancelled).not.toHaveBeenCalled()
  const frame = { type: 'snapshot', data: { messages: [{ id: 'expected', content: 'Complete', jobStatus: 'completed' }] } }
  stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
  await expect(pending).resolves.toMatchObject({ ok: true, data: { outcome: 'completed', reply: { id: 'hark_expected' } } })
  const terminals = send.mock.calls.filter(([, payload]) => payload.type === 'stream' && payload.done)
  expect(terminals).toHaveLength(1)
  expect(terminals[0]?.[1]).toMatchObject({ messageId: 'hark_expected', text: 'Complete' })
})

it('only allows the owning renderer to cancel a watch request', async () => {
  fetch.mockReset()
  send.mockClear()
  const cancel = vi.fn()
  fetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/event-stream' } }))
  const owner = primaryEvent
  const pending = handler(owner, replyWatch)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  const request = { accountId, op: 'cancelRequest', requestId: 'watch' } as const
  const foreign = renderer(2)
  await expect(handler({ sender: foreign, senderFrame: foreign.mainFrame }, request)).rejects.toThrow('Desktop window required')
  expect(cancel).not.toHaveBeenCalled()
  await handler(owner, request)
  await expect(pending).resolves.toMatchObject({ data: { outcome: 'cancelled', reply: null } })
  expect(cancel).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

it('rejects a malformed project response even when it contains main-conversation metadata', async () => {
  fetch.mockReset().mockResolvedValueOnce(Response.json({ conversationId: ' ', id: 'request-id', main: { id: 'main' } }))
  await expect(handler(primaryEvent, { accountId, op: 'createConversation', title: 'Room' }))
    .resolves.toMatchObject({ ok: false, message: 'Hark returned no project ID' })
  expect(fetch).toHaveBeenCalledOnce()
})

it('rejects non-primary senders on all 6 hark channels with zero network or login side effects', async () => {
  const invalidEvents: Array<[string, unknown]> = [
    ['foreign sender', { sender: renderer(2), senderFrame: primaryRenderer.mainFrame }],
    ['spoofed sender id', { sender: { id: primaryRenderer.id }, senderFrame: primaryRenderer.mainFrame }],
    ['subframe', { sender: primaryRenderer, senderFrame: { id: 'sub' } }],
    ['null senderFrame', { sender: primaryRenderer, senderFrame: null }],
    ['missing senderFrame', { sender: primaryRenderer }],
    ['undefined event', undefined]
  ]
  const calls: Array<[string, unknown[]]> = [
    [HARK_CHANNELS.openLogin, [{ accountId }]],
    [HARK_CHANNELS.cancelLogin, [accountId]],
    [HARK_CHANNELS.authStatus, [accountId]],
    [HARK_CHANNELS.importCredentials, [{ accountId, rawInput: 'cookie=secret' }]],
    [HARK_CHANNELS.clearAuth, [accountId]],
    [HARK_CHANNELS.rpc, [{ accountId, op: 'createConversation', title: 'Room' }]]
  ]
  expect(handlersByChannel.size).toBe(6)
  for (const [label, event] of invalidEvents) {
    for (const [channel, args] of calls) {
      const fn = handlersByChannel.get(channel)!
      await expect(Promise.resolve().then(() => fn(event, ...args)), `${label} -> ${channel}`).rejects.toThrow(
        'Desktop window required'
      )
    }
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

it('gives connect actions a hark:connect command so the click asks for the auth link', async () => {
  const { mapHarkRichWidgets } = await import('./harkIpc')
  const widgets = mapHarkRichWidgets({
    id: 'm1', role: 'assistant', content: '',
    actions: [{ kind: 'connect_connector', connector: 'github', label: 'Connect GitHub' }, { kind: 'link', label: 'Open' }]
  } as Parameters<typeof mapHarkRichWidgets>[0])
  expect(widgets?.[0]).toMatchObject({
    kind: 'text_with_button',
    buttons: [
      { label: 'Connect GitHub', actionText: 'Connect github', command: 'hark:connect:github' },
      { label: 'Open', actionText: 'Open' }
    ]
  })
  expect(widgets?.[0]?.kind === 'text_with_button' && widgets[0].buttons[1]).not.toHaveProperty('command')
})

it('advances observeProject fallback poll cursor on frameless responses and stops on 401', async () => {
  vi.useFakeTimers()
  fetch.mockReset()
  send.mockClear()
  // SSE ends immediately -> observeProject enters its 5-poll fallback.
  fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { c.close() } }), {
    headers: { 'content-type': 'text/event-stream' }
  }))
  fetch.mockResolvedValueOnce(Response.json({ cursor: 'c1', floor: 'f1' }))
  fetch.mockResolvedValueOnce(Response.json({ cursor: 'c2', floor: 'f1' }))
  fetch.mockResolvedValue(new Response('unauthorized', { status: 401 }))

  await handler(primaryEvent, { accountId, op: 'observeProject', conversationId: 'project', subscription: 'sub-obs' })
  await vi.advanceTimersByTimeAsync(50)
  const pollCalls = () => fetch.mock.calls.filter(([url]) => String(url).includes('/api/sync/poll'))
  expect(pollCalls()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(3_100)
  expect(pollCalls().length).toBeGreaterThanOrEqual(2)
  const secondPoll = new URL(String(pollCalls()[1]![0]))
  expect(secondPoll.searchParams.get('first')).toBeNull()
  expect(secondPoll.searchParams.get('cursor')).toBe('c1')
  expect(secondPoll.searchParams.get('floor')).toBe('f1')

  // All subsequent SSE/poll attempts return 401; the observer must stop rather than loop forever.
  await vi.advanceTimersByTimeAsync(60_000)
  const callsAfter401 = fetch.mock.calls.length
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetch.mock.calls.length).toBe(callsAfter401)
})
