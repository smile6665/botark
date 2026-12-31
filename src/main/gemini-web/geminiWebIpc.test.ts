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

  beforeAll(() => {
    registerGeminiWebIpc()
    sendHandler = handle.mock.calls.find(([channel]) => channel === GEMINI_WEB_CHANNELS.sendMessage)?.[1]
  })

  beforeEach(() => {
    sendAndStream.mockReset()
    resolveDefaultModelId.mockReset().mockResolvedValue(undefined)
  })

  it('resolves and forwards the default model when omitted and preserves explicit modelId', async () => {
    resolveDefaultModelId.mockResolvedValueOnce('1111111111111111')
    sendAndStream.mockResolvedValue({ sessionId: '', messageId: 'msg-m1' })

    await sendHandler({}, { accountId: 'acct', conversationId: 'bot-1', text: 'Hi' })
    expect(resolveDefaultModelId).toHaveBeenCalledWith('acct')
    expect(sendAndStream).toHaveBeenLastCalledWith(expect.objectContaining({
      accountId: 'acct',
      modelId: '1111111111111111'
    }))

    resolveDefaultModelId.mockClear()
    await sendHandler({}, { accountId: 'acct', conversationId: 'bot-1', text: 'Hi', modelId: '2222222222222222' })
    expect(resolveDefaultModelId).not.toHaveBeenCalled()
    expect(sendAndStream).toHaveBeenLastCalledWith(expect.objectContaining({
      accountId: 'acct',
      modelId: '2222222222222222'
    }))
  })

  it('allows image-only messages with empty text and forwards normalized attachments', async () => {
    sendAndStream.mockResolvedValueOnce({ sessionId: '', messageId: 'msg-1' })
    const res = await sendHandler({}, {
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
    await expect(sendHandler({}, { accountId: 'acct', conversationId: 'bot-1', text: '   ' }))
      .resolves.toMatchObject({ ok: false, status: 400 })
    await expect(sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: [{ name: 'a.png', mimeType: 'image/png', size: -1 }]
    })).resolves.toMatchObject({ ok: false, status: 400 })
    await expect(sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: 'not-an-array'
    })).resolves.toMatchObject({ ok: false, status: 400 })
    expect(sendAndStream).not.toHaveBeenCalled()
  })

  it('preserves GeminiWebRpcError status and attachment error codes in the IPC response', async () => {
    sendAndStream.mockRejectedValueOnce(new GeminiWebRpcError(415, 'Unsupported file', 'UNSUPPORTED_TYPE'))
    await expect(sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: [{ name: 'doc.pdf', mimeType: 'application/pdf', size: 8, dataBase64: 'AA==' }]
    })).resolves.toEqual({ ok: false, status: 415, message: 'Unsupported file', code: 'UNSUPPORTED_TYPE' })
  })

  it('forwards deliveryUnconfirmed while preserving TRANSPORT_ABORTED/NETWORK codes and omitting it on explicit errors', async () => {
    sendAndStream.mockRejectedValueOnce(new GeminiWebRpcError(502, 'aborted', 'TRANSPORT_ABORTED', undefined, true))
    await expect(sendHandler({}, {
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
    await expect(sendHandler({}, {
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
    await expect(sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi'
    })).resolves.toEqual({ ok: false, status: 499, message: 'cancelled', code: 'ABORTED' })
  })
})
