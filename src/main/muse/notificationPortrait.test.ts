import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { isMuseNotificationPortrait, portraitScript } from './notificationPortrait'

vi.mock('electron', () => ({ session: {} }))
vi.mock('../webContentsViewManager', () => ({}))

const portrait = 'data:image/png;base64,AAAA'
const source = 'blob:https://muse.ai/small'
class MockNotification {
  static permission = 'granted'
  constructor(readonly title: string, readonly options: { tag?: string; icon?: string; body?: string }) {}
}
function createPage(origin = 'https://muse.ai') {
  const window = { Notification: MockNotification }
  const install = (image: string | null) => runInNewContext(portraitScript(image), { window, location: { origin } })
  install(portrait)
  return { window, install }
}

describe('Muse browser notification portraits', () => {
  it('accepts only nonempty bounded base64 stills', () => {
    expect(isMuseNotificationPortrait(portrait)).toBe(true)
    for (const data of ['data:image/png;base64,', 'data:image/png;base64,@@', 'data:image/svg+xml;base64,AAAA',
      'data:video/mp4;base64,AAAA', portrait + 'A'.repeat(750_000)]) {
      expect(isMuseNotificationPortrait(data)).toBe(false)
    }
  })

  it('does not learn a generic approval icon as a portrait', () => {
    const { window } = createPage()
    const icon = '/app-logo.png'
    expect(new window.Notification('Approve', { icon, tag: 'hatch_pending_approval' }).options.icon).toBe(portrait)
    expect(new window.Notification('Update', { icon }).options.icon).toBe(icon)
    expect(new window.Notification('Update', { icon, tag: 'system_update' }).options.icon).toBe(icon)
  })

  it('uses the full still for single and grouped reminders and preserves the native object', () => {
    const { window, install } = createPage()
    const options = Object.freeze({ tag: 'hatch_pending_approval', icon: source, body: 'Review', requireInteraction: true })
    const item = new window.Notification('Test', options)
    expect(item).toBeInstanceOf(MockNotification)
    expect(item.options.icon).toBe(portrait)
    expect(item.options.body).toBe('Review')
    expect(item.options.tag).toBe(options.tag)
    expect(item.options).toHaveProperty('requireInteraction', true)
    expect({ ...item.options }).toEqual({ ...options, icon: portrait })
    expect(options.icon).toBe(source)
    expect(window.Notification.permission).toBe('granted')
    const wrapper = window.Notification
    install('updated')
    expect(window.Notification).toBe(wrapper)
    expect(new window.Notification('Next', { icon: source }).options.icon).toBe('updated')
    expect(new window.Notification('Next', { tag: 'hatch_pending_approval:group', icon: 'small' }).options.icon).toBe('updated')
    install(null)
    expect(window.Notification).toBe(MockNotification)
  })

  it('defines the substituted icon as writable and configurable', () => {
    const { window } = createPage()
    const item = new window.Notification('Approval', Object.freeze({ tag: 'hatch_pending_approval', icon: source }))
    expect(Object.getOwnPropertyDescriptor(item.options, 'icon')).toEqual({
      value: portrait,
      enumerable: true,
      writable: true,
      configurable: true
    })
    item.options.icon = 'data:image/png;base64,BBBB'
    expect(item.options.icon).toBe('data:image/png;base64,BBBB')
    expect(delete item.options.icon).toBe(true)
    expect(item.options.icon).toBe(source)
  })

  it('covers related avatar URLs without changing text-only, unrelated or off-origin notices', () => {
    const { window } = createPage()
    expect(new window.Notification('A', { tag: 'hatch_message', icon: '/api/avatar/32' }).options.icon).toBe(portrait)
    expect(new window.Notification('B', { tag: 'hatch_pending_approval' }).options.icon).toBeUndefined()
    expect(new window.Notification('C', { icon: '/app-logo.png' }).options.icon).toBe('/app-logo.png')
    expect(createPage('https://example.org').window.Notification).toBe(MockNotification)
  })
})
