import { session, type App, type Session, type WebContents } from 'electron'
import { partitionForAccount } from '../webContentsViewManager'

// The Muse web client builds its own browser notifications independently of
// BotArk's native notification center. Keep the original Notification object:
// the page owns its click handlers, tag, replacement and dismissal behavior.
export function portraitScript(portrait: string | null): string {
  return `(() => {
    if (location.origin !== 'https://muse.ai' || typeof window.Notification !== 'function') return
    const key = Symbol.for('botark.muse.notificationPortrait')
    const image = ${JSON.stringify(portrait)}
    const previous = window[key]
    if (previous) {
      previous.image = image
      if (!image) {
        if (window.Notification === previous.wrapper) window.Notification = previous.original
        delete window[key]
      }
      return
    }
    if (!image) return
    const state = { image, original: window.Notification, source: '' }
    state.wrapper = new Proxy(state.original, {
      construct(target, args, newTarget) {
        const options = args[1]
        if (state.image && options && typeof options.icon === 'string' && options.icon) {
          const tag = typeof options.tag === 'string' ? options.tag : ''
          const approval = tag.startsWith('hatch_pending_approval')
          const samePortrait = options.icon === state.source && (!tag || tag.startsWith('hatch_'))
          const avatar = /^hatch_/.test(tag) && /(?:^|[/?&=_-])avatar(?:[/?&=_.-]|$)/i.test(options.icon)
          if (approval || samePortrait || avatar) {
            if (approval) state.source = avatar || options.icon.startsWith('blob:https://muse.ai/') ? options.icon : ''
            args[1] = { __proto__: options, ...options, icon: state.image }
          }
        }
        return Reflect.construct(target, args, newTarget)
      }
    })
    window.Notification = state.wrapper
    window[key] = state
  })()`
}

// Only an account's own Muse documents may receive its still. Never send
// video data, or expose the avatar to a login redirect or another partition.
const portraits = new WeakMap<Session, string>()
const pages = new Set<WebContents>()
let installed = false

function applyPortrait(page: WebContents, partition: Session, image: string | null): void {
  try {
    if (page.isDestroyed() || page.session !== partition ||
        new URL(page.getURL()).origin !== 'https://muse.ai') return
    void page.executeJavaScript(portraitScript(image)).catch(() => {})
  } catch { /* The document may already have navigated or closed. */ }
}

export function registerMuseNotificationPortraits(app: App): void {
  if (installed || process.platform !== 'win32') return
  installed = true
  app.on('web-contents-created', (_event, page) => {
    pages.add(page)
    page.once('destroyed', () => pages.delete(page))
    page.on('dom-ready', () => {
      if (page.isDestroyed()) return
      const partition = page.session
      const image = portraits.get(partition)
      if (image) applyPortrait(page, partition, image)
    })
  })
}

export function isMuseNotificationPortrait(data: string): boolean {
  if (data.length >= 750_000 || !/^data:image\/(png|jpeg|webp|gif);base64,/i.test(data)) return false
  const payload = data.slice(data.indexOf(',') + 1)
  return payload.length > 0 && Buffer.from(payload, 'base64').toString('base64') === payload
}

export function updateMuseNotificationPortrait(accountId: string, data?: string): void {
  if (!installed) return
  const partition = session.fromPartition(partitionForAccount(accountId))
  const image = data && isMuseNotificationPortrait(data) ? data : null
  if (image) portraits.set(partition, image)
  else if (!portraits.delete(partition)) return
  for (const page of pages) applyPortrait(page, partition, image)
}
