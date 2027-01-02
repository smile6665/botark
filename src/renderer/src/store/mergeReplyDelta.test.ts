import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { mergeReplyDelta } from './historyNormalizers'

const reply = (text: string): ChatMessage => ({
  id: 'muse_native_1',
  botId: 'bot',
  accountId: 'acc',
  role: 'bot',
  text,
  createdAt: 1
})

describe('mergeReplyDelta streaming', () => {
  it('applies growing Muse snapshots and equal-length rewrites while the bubble is live', () => {
    const started = mergeReplyDelta(reply('Hello'), { text: 'Hello world' }, false)
    expect(started.text).toBe('Hello world')
    const rewritten = mergeReplyDelta(started, { text: 'Hello Muse!' }, false)
    expect(rewritten.text).toBe('Hello Muse!')
  })

  it('lets the first real tokens replace a longer placeholder instead of waiting to outgrow it', () => {
    const next = mergeReplyDelta(reply('Working on it…'), { text: 'Hi' }, false)
    expect(next.text).toBe('Hi')
  })

  it('still ignores shorter reconnect prefixes and late snapshots after the reply is final', () => {
    const live = reply('Hello world')
    expect(mergeReplyDelta(live, { text: 'Hello' }, false)).toBe(live)
    const final = reply('Hello world')
    expect(mergeReplyDelta(final, { text: 'Hello world!!!' }, true)).toBe(final)
  })

  it('keeps applying every growing snapshot of a long live Muse reply', () => {
    const full = '你好，这是一段很长的 Muse 回复。' + '后续内容会继续追加。'.repeat(30)
    let current = reply(full.slice(0, 2))
    const seen = [current.text]
    for (let length = 3; length <= full.length; length += 1) {
      current = mergeReplyDelta(current, { text: full.slice(0, length) }, false)
      seen.push(current.text)
    }
    expect(seen[0]).toBe(full.slice(0, 2))
    expect(seen.at(-1)).toBe(full)
    expect(seen).toHaveLength(full.length - 1)
    expect(seen.every((text, index) => text === full.slice(0, index + 2))).toBe(true)
  })
})
