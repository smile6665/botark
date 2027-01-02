import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { deliveryAfterError } from '@/store/delivery'
import type { ChatMessage } from '@/types'
import { MessageBubble } from './MessageBubble'

function userMessage(patch: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    botId: 'bot_muse',
    accountId: 'acc_muse',
    role: 'user',
    text: '即时账户那个选项',
    createdAt: 1,
    ...patch
  }
}

describe('MessageBubble delivery states (#223)', () => {
  it.each([false, true])('renders a superseded user message neutrally without a red error or Retry action (accepted: %s)', (accepted) => {
    const state = deliveryAfterError(accepted, 'other', "Error invoking remote method 'bothub:muse:rpc': Error: Muse turn superseded")
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: userMessage({ delivery: state.delivery, error: state.error }),
      isFirstInRun: true,
      isLastInRun: false,
      onRetry: vi.fn()
    }))
    expect(html).toContain('即时账户那个选项')
    expect(html).not.toContain('已被后续新消息替代')
    expect(html).not.toContain('已送达，后续新消息已接替等待')
    expect(html).not.toContain('text-status-error-ink')
    expect(html).not.toContain('text-status-attention-ink')
    expect(html).not.toContain('bg-status-error/10')
    expect(html).not.toContain('Retry')
    expect(html).not.toContain('Send again')
  })

  it('keeps genuine send failures red with Retry', () => {
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: userMessage({ delivery: 'failed', error: 'Network offline' }),
      isFirstInRun: true,
      isLastInRun: true,
      onRetry: vi.fn()
    }))
    expect(html).toContain('Network offline')
    expect(html).toContain('text-status-error-ink')
    expect(html).toContain('bg-status-error/10')
    expect(html).toContain('Retry')
  })

  function geminiBubble(patch: Partial<ChatMessage>, isLastInRun = true) {
    return renderToStaticMarkup(createElement(MessageBubble, {
      bot: {
        id: 'bot_gw', name: 'Gemini Web', emoji: '', description: '', platformId: 'gemini-web',
        groupId: 'g', accountIds: ['acc_gw'], activeAccountId: 'acc_gw', memory: [], notes: '', createdAt: 1, unread: 0
      },
      message: userMessage({
        botId: 'bot_gw',
        accountId: 'acc_gw',
        ...patch
      }),
      isFirstInRun: true,
      isLastInRun,
      onRetry: vi.fn()
    }))
  }

  it.each(['sending', 'accepted', 'sent'] as const)('renders Gemini Web %s without receipts or extra controls', delivery => {
    const state = { delivery, error: '送达未确认，请先检查历史记录后再决定是否重发' }
    expect(geminiBubble(state)).toBe(geminiBubble({}))
    expect(geminiBubble(state, false)).toBe(geminiBubble({}, false))
    expect(geminiBubble(state)).toContain('即时账户那个选项')
  })

  it('keeps actionable Gemini Web errors and only offers Retry for a definite failure', () => {
    const html = geminiBubble({ delivery: 'failed', error: 'Unsupported file type' })
    expect(html).toContain('Unsupported file type')
    expect(html).toContain('Retry')
    const unconfirmedFailed = geminiBubble({
      delivery: 'failed',
      deliveryUnconfirmed: true,
      error: '送达未确认，请先检查历史记录后再决定是否重发'
    })
    expect(unconfirmedFailed).toContain('送达未确认，请先检查历史记录后再决定是否重发')
    expect(unconfirmedFailed).toContain('text-status-error-ink')
    expect(unconfirmedFailed).not.toContain('Retry')
    const unconfirmedNoReply = geminiBubble({
      delivery: 'no-reply',
      deliveryUnconfirmed: true,
      error: '送达未确认，请先检查历史记录后再决定是否重发'
    })
    expect(unconfirmedNoReply).toContain('送达未确认，请先检查历史记录后再决定是否重发')
    expect(unconfirmedNoReply).toContain('text-status-attention-ink')
    expect(unconfirmedNoReply).not.toContain('Send again')
  })

  it('keeps Send again for non-Gemini-Web bots even if deliveryUnconfirmed is set', () => {
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      bot: {
        id: 'bot_muse', name: 'Muse', emoji: '', description: '', platformId: 'meta-muse',
        groupId: 'g', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', memory: [], notes: '', createdAt: 1, unread: 0
      },
      message: userMessage({
        delivery: 'no-reply',
        deliveryUnconfirmed: true,
        error: '已送达，但没有收到回复'
      }),
      isFirstInRun: true,
      isLastInRun: true,
      onRetry: vi.fn()
    }))
    expect(html).toContain('Send again')
  })

  it('keeps Send again on confirmed delivered no-reply messages without deliveryUnconfirmed', () => {
    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: userMessage({
        delivery: 'no-reply',
        error: '已送达，但没有收到回复'
      }),
      isFirstInRun: true,
      isLastInRun: true,
      onRetry: vi.fn()
    }))
    expect(html).toContain('Delivered, but no reply received')
    expect(html).toContain('Send again')
  })
})
