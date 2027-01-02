import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GEMINI_WEB_CHANNELS, type GeminiWebSendResponse } from '@shared/ipc'

const { handle, sendAndStream, resolveDefaultModelId } = vi.hoisted(() => ({
  handle: vi.fn(),
  sendAndStream: vi.fn(),
  resolveDefaultModelId: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: { handle },
  session: { fromPartition: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined }
}))

vi.mock('./geminiWebClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./geminiWebClient')>()
  return {
    ...actual,
    resolveDefaultGeminiWebModelId: resolveDefaultModelId,
    sendAndStreamGeminiWebMessage: sendAndStream
  }
})

vi.mock('./geminiWebLogin', () => ({
  closeGeminiWebLoginWindow: vi.fn(),
  completeGeminiWebCredentialImport: vi.fn(),
  onGeminiWebLoginEvent: vi.fn(),
  openGeminiWebLoginWindow: vi.fn()
}))

import { GeminiWebRpcError } from './geminiWebClient'
import { registerGeminiWebIpc } from './geminiWebIpc'

describe('Gemini Web sendMessage IPC attachment handling', () => {
  let sendHandler: (event: unknown, request: unknown) => Promise<GeminiWebSendResponse>
  const handlersByChannel = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const mainFrame = { id: 'main' }
  const webContents = { id: 1, mainFrame, isDestroyed: () => false }
  const primaryWindow = { isDestroyed: () => false, webContents }
  const mainFrameEvent = { sender: webContents, senderFrame: mainFrame }

  beforeAll(() => {
    registerGeminiWebIpc(() => primaryWindow as never)
    for (const [channel, fn] of handle.mock.calls) {
      handlersByChannel.set(channel as string, fn as (event: unknown, ...args: unknown[]) => unknown)
    }
    sendHandler = handlersByChannel.get(GEMINI_WEB_CHANNELS.sendMessage) as (
      event: unknown,
      request: unknown
    ) => Promise<GeminiWebSendResponse>
  })

  beforeEach(() => {
    sendAndStream.mockReset()
    resolveDefaultModelId.mockReset().mockResolvedValue(undefined)
  })

  it('resolves and forwards the default model when omitted and preserves explicit modelId', async () => {
    resolveDefaultModelId.mockResolvedValueOnce('1111111111111111')
    sendAndStream.mockResolvedValue({ sessionId: '', messageId: 'msg-m1' })

    await sendHandler(mainFrameEvent, { accountId: 'acct', conversationId: 'bot-1', text: 'Hi' })
    expect(resolveDefaultModelId).toHaveBeenCalledWith('acct')
    expect(sendAndStream).toHaveBeenLastCalledWith(expect.objectContaining({
      accountId: 'acct',
      modelId: '1111111111111111'
    }))

    resolveDefaultModelId.mockClear()
    await sendHandler(mainFrameEvent, { accountId: 'acct', conversationId: 'bot-1', text: 'Hi', modelId: '2222222222222222' })
    expect(resolveDefaultModelId).not.toHaveBeenCalled()
    expect(sendAndStream).toHaveBeenLastCalledWith(expect.objectContaining({
      accountId: 'acct',
      modelId: '2222222222222222'
    }))
  })

  it('allows image-only messages with empty text and forwards normalized attachments', async () => {
    sendAndStream.mockResolvedValueOnce({ sessionId: '', messageId: 'msg-1' })
    const res = await sendHandler(mainFrameEvent, {
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-1',
      text: '',
      attachments: [{ name: 'a.png', mimeType: 'image/png', size: 8, dataBase64: 'AA==' }]
    })
    expect(res).toEqual({ ok: true, sessionId: '', messageId: 'msg-1' })
    expect(sendAndStream).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acct',
      text: '',
      attachments: [{ name: 'a.png', mimeType: 'image/png', size: 8, dataBase64: 'AA==' }]
    }))
  })

  it('rejects empty text without attachments and malformed attachment payloads before calling the client', async () => {
    await expect(sendHandler(mainFrameEvent, { accountId: 'acct', conversationId: 'bot-1', text: '   ' }))
      .resolves.toMatchObject({ ok: false, status: 400 })
    await expect(sendHandler(mainFrameEvent, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: [{ name: 'a.png', mimeType: 'image/png', size: -1 }]
    })).resolves.toMatchObject({ ok: false, status: 400 })
    await expect(sendHandler(mainFrameEvent, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: 'not-an-array'
    })).resolves.toMatchObject({ ok: false, status: 400 })
    expect(sendAndStream).not.toHaveBeenCalled()
  })

  it('preserves GeminiWebRpcError status and attachment error codes in the IPC response', async () => {
    sendAndStream.mockRejectedValueOnce(new GeminiWebRpcError(415, 'Unsupported file', 'UNSUPPORTED_TYPE'))
    await expect(sendHandler(mainFrameEvent, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: [{ name: 'doc.pdf', mimeType: 'application/pdf', size: 8, dataBase64: 'AA==' }]
    })).resolves.toEqual({ ok: false, status: 415, message: 'Unsupported file', code: 'UNSUPPORTED_TYPE' })
  })

  it('forwards deliveryUnconfirmed while preserving TRANSPORT_ABORTED/NETWORK codes and omitting it on explicit errors', async () => {
    sendAndStream.mockRejectedValueOnce(new GeminiWebRpcError(502, 'aborted', 'TRANSPORT_ABORTED', undefined, true))
    await expect(sendHandler(mainFrameEvent, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi'
    })).resolves.toEqual({
      ok: false,
      status: 502,
      message: 'aborted',
      code: 'TRANSPORT_ABORTED',
      deliveryUnconfirmed: true
    })

    sendAndStream.mockRejectedValueOnce(new GeminiWebRpcError(502, 'net', 'NETWORK', undefined, true))
    await expect(sendHandler(mainFrameEvent, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi'
    })).resolves.toEqual({
      ok: false,
      status: 502,
      message: 'net',
      code: 'NETWORK',
      deliveryUnconfirmed: true
    })

    sendAndStream.mockRejectedValueOnce(new GeminiWebRpcError(499, 'cancelled', 'ABORTED'))
    await expect(sendHandler(mainFrameEvent, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi'
    })).resolves.toEqual({ ok: false, status: 499, message: 'cancelled', code: 'ABORTED' })
  })

  it('rejects non-primary senders on all 9 gemini-web channels with zero network calls', async () => {
    const { openGeminiWebLoginWindow } = await import('./geminiWebLogin')
    const invalidEvents: Array<[string, unknown]> = [
      ['foreign sender', { sender: { id: 2, mainFrame }, senderFrame: mainFrame }],
      ['spoofed sender id', { sender: { id: webContents.id, mainFrame }, senderFrame: mainFrame }],
      ['subframe', { sender: webContents, senderFrame: { id: 'sub' } }],
      ['null senderFrame', { sender: webContents, senderFrame: null }],
      ['missing senderFrame', { sender: webContents }],
      ['undefined event', undefined]
    ]
    const calls: Array<[string, unknown[]]> = [
      [GEMINI_WEB_CHANNELS.openLogin, [{ accountId: 'acct' }]],
      [GEMINI_WEB_CHANNELS.importCredentials, [{ accountId: 'acct', rawInput: 'SAPISID=x' }]],
      [GEMINI_WEB_CHANNELS.cancelLogin, ['acct']],
      [GEMINI_WEB_CHANNELS.clearAuth, ['acct']],
      [GEMINI_WEB_CHANNELS.authStatus, ['acct']],
      [GEMINI_WEB_CHANNELS.listAccounts, []],
      [GEMINI_WEB_CHANNELS.cancelRun, ['acct']],
      [GEMINI_WEB_CHANNELS.sendMessage, [{ accountId: 'acct', conversationId: 'bot-1', text: 'Hi' }]],
      [GEMINI_WEB_CHANNELS.rpc, [{ accountId: 'acct', action: 'profile' }]]
    ]
    expect(handlersByChannel.size).toBe(9)
    for (const [label, event] of invalidEvents) {
      for (const [channel, args] of calls) {
        const fn = handlersByChannel.get(channel)!
        await expect(Promise.resolve().then(() => fn(event, ...args)), `${label} -> ${channel}`).rejects.toThrow(
          'Desktop window required'
        )
      }
    }
    expect(sendAndStream).not.toHaveBeenCalled()
    expect(openGeminiWebLoginWindow).not.toHaveBeenCalled()
  })
})
