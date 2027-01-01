import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { formatMessageTime } from '@/lib/format'
import type { RoomMember, RoomMessage } from './model'
import { RoomMessageRow } from './RoomView'

const member: RoomMember = { botId: 'b', accountId: 'a', platform: 'hermes', name: 'Hermes', cursor: 0 }
const at = new Date(2026, 4, 3, 9, 7).getTime()
const render = (message: RoomMessage, finalDeliverable = false) => renderToStaticMarkup(createElement(RoomMessageRow, {
  members: [member], message, finalDeliverable, onMentionReply: vi.fn(), onExport: vi.fn(), onBranch: vi.fn()
}))
const reply: RoomMessage = { id: '1', author: 'Hermes', authorBotId: 'b', text: 'Done', createdAt: at }

describe('time on room messages', () => {
  it('shows the time on replies, final answers and own messages', () => {
    const own: RoomMessage = { id: '2', author: 'User', text: 'Please start', createdAt: at }
    for (const markup of [render(reply), render(reply, true), render(own)]) {
      expect(markup).toContain('data-message-time')
      expect(markup).toContain(new Date(at).toISOString())
      expect(markup).toContain('data-testid="room-branch-from-here"')
    }
  })

  it('shows none on older messages without a time, or with an unusable one', () => {
    expect(render({ ...reply, createdAt: undefined })).not.toContain('data-message-time')
    expect(render({ ...reply, createdAt: 1e300 })).not.toContain('data-message-time')
  })

  it('adds the date on other days and the year in other years', () => {
    const today = formatMessageTime(at, 'en', at + 1000)
    const later = formatMessageTime(at, 'en', at + 3 * 86_400_000)
    const nextYear = formatMessageTime(at, 'en', at + 366 * 86_400_000)
    expect(today).toBe('09:07')
    expect(later).toContain(today)
    expect(later).toContain('May')
    expect(later).not.toContain('2026')
    expect(nextYear).toContain('2026')
  })
})
