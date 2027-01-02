import { describe, expect, it, vi } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'
import { desktopNotice } from '@/lib/desktopCopy'
import * as attachmentDraftModule from './attachmentDraft'

const { createAttachmentDraft } = attachmentDraftModule
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { createInlineLinkScanner, MarkdownText } from './MarkdownText'

describe('attachment drafts', () => {
  it('blocks sending immediately and preserves selection order across overlapping reads', async () => {
    const draft = createAttachmentDraft(() => undefined)
    const slow = new File(['a'], 'first.png')
    let finish!: (data: ArrayBuffer) => void
    vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finish = resolve }))

    const first = draft.add([slow])
    expect(draft.forSend()).toBeNull()
    await draft.add([new File(['b'], 'second.txt')])
    expect(draft.forSend()).toBeNull()
    finish(new Uint8Array([97]).buffer)
    await first

    expect(draft.forSend()).toMatchObject([
      { name: 'first.png', mimeType: 'image/png', dataBase64: 'YQ==' },
      { name: 'second.txt', dataBase64: 'Yg==' }
    ])
  })

  it('keeps files that read successfully and requires failed files to be removed before sending', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed)
    const failed = new File(['a'], 'failed.txt')
    vi.spyOn(failed, 'arrayBuffer').mockRejectedValue(new Error('unreadable'))
    const big = new File(['not really this large'], 'large.png')
    vi.spyOn(big, 'size', 'get').mockReturnValue(21 * 1024 * 1024)
    const empty = new File([], 'empty.txt')

    await draft.add([failed, big, empty, new File(['ok'], 'good.txt')])

    const entries = changed.mock.lastCall![0]
    expect(entries.map((entry: { status: string }) => entry.status)).toEqual([
      'read-failed', 'too-large', 'empty', 'ready'
    ])
    expect(draft.forSend()).toBeNull()
    for (const entry of entries.slice(0, 3)) draft.remove(entry.file.id)
    expect(draft.forSend()).toMatchObject([{ name: 'good.txt', dataBase64: 'b2s=' }])
  })

  it('does not restore a removed or cleared file when its read completes', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed)
    const slow = new File(['a'], 'old.txt')
    let finish!: (data: ArrayBuffer) => void
    vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finish = resolve }))

    const first = draft.add([slow])
    draft.remove(changed.mock.lastCall![0][0].file.id)
    expect(draft.forSend()).toEqual([])
    draft.clear()
    await draft.add([new File(['b'], 'new.txt')])
    finish(new Uint8Array([97]).buffer)
    await first

    expect(draft.forSend()).toMatchObject([{ name: 'new.txt' }])
  })

  it('uses a browser data URL read and keeps the base64 payload only', async () => {
    let finish!: () => void
    const file = new File(['audio'], 'sample.wav')
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer')
    class Reader {
      result: string | null = null
      onload?: () => void
      readAsDataURL() {
        finish = () => {
          this.result = 'data:audio/wav;base64,YXVkaW8='
          this.onload?.()
        }
      }
    }
    vi.stubGlobal('FileReader', Reader)
    try {
      const draft = createAttachmentDraft(() => undefined)
      const reading = draft.add([file])
      expect(draft.forSend()).toBeNull()
      finish()
      await reading
      expect(arrayBuffer).not.toHaveBeenCalled()
      expect(draft.forSend()).toMatchObject([{ name: 'sample.wav', mimeType: 'audio/wav', dataBase64: 'YXVkaW8=' }])
    } finally {
      vi.unstubAllGlobals()
      arrayBuffer.mockRestore()
    }
  })

  it('joins multiple encoding chunks without adding padding in the middle', async () => {
    const bytes = Uint8Array.from({ length: 51_200 }, (_, i) => i % 256)
    const draft = createAttachmentDraft(() => undefined)
    await draft.add([new File([bytes], 'chunked.dat')])
    expect(draft.forSend()?.[0]?.dataBase64).toBe(Buffer.from(bytes).toString('base64'))
  })

  it('marks attachments unsupported without reading file bytes and blocks sending until removed', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed, () => 'unsupported')
    const file = new File(['image-bytes'], 'clipboard.png', { type: 'image/png' })
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer')

    await draft.add([file])

    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(changed.mock.lastCall![0]).toMatchObject([
      { status: 'unsupported', reason: 'unsupported', file: { name: 'clipboard.png' } }
    ])
    expect(draft.forSend()).toBeNull()
    draft.remove(changed.mock.lastCall![0][0].file.id)
    expect(draft.forSend()).toEqual([])
  })

  it('stores an unsupported reason code and localizes it at render time for the current locale', async () => {
    const originalLocale = usePrefsStore.getState().locale
    usePrefsStore.setState({ locale: 'en' })
    try {
      const changed = vi.fn()
      const draft = createAttachmentDraft(changed, () => 'orca')
      await draft.add([new File(['bytes'], 'doc.pdf', { type: 'application/pdf' })])
      const entry = changed.mock.lastCall![0][0]
      expect(entry.status).toBe('unsupported')
      expect(entry.reason).toBe('orca')
      expect(entry.error).toBeUndefined()

      const formatReason = (attachmentDraftModule as unknown as Record<string, unknown>).formatUnsupportedAttachmentReason as
        | ((reason?: string) => string)
        | undefined
      expect(typeof formatReason).toBe('function')
      expect(formatReason!(entry.reason)).toBe('Orca does not support direct attachments yet')
      usePrefsStore.setState({ locale: 'zh' })
      expect(formatReason!(entry.reason)).toBe('Orca 暂不支持直接发送附件')
    } finally {
      usePrefsStore.setState({ locale: originalLocale })
    }
  })

  it('lets an unmounted owner gate late read completions without permanently disabling the controller', async () => {
    let active = true
    const changed = vi.fn()
    const draft = createAttachmentDraft((next) => {
      if (active) changed(next)
    })
    const slow = new File(['a'], 'slow.txt')
    let finish!: (buf: ArrayBuffer) => void
    vi.spyOn(slow, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finish = resolve }))

    const pending = draft.add([slow])
    expect(changed).toHaveBeenCalledTimes(1)
    active = false
    finish(new Uint8Array([97]).buffer)
    await pending
    expect(changed).toHaveBeenCalledTimes(1)

    active = true
    await draft.add([new File(['b'], 'next.txt')])
    expect(draft.forSend()).toMatchObject([{ name: 'slow.txt', dataBase64: 'YQ==' }, { name: 'next.txt', dataBase64: 'Yg==' }])
  })

  it('accepts PNG, JPEG, WebP, and GIF images on Gemini Web', async () => {
    const draft = createAttachmentDraft(() => undefined, undefined, [], () => 'gemini-web')
    await draft.add([
      new File(['png'], 'a.png', { type: 'image/png' }),
      new File(['jpg'], 'b.jpg', { type: 'image/jpeg' }),
      new File(['webp'], 'c.webp', { type: 'image/webp' }),
      new File(['gif'], 'd.gif', { type: 'image/gif' })
    ])
    expect(draft.forSend()).toMatchObject([
      { name: 'a.png', mimeType: 'image/png', dataBase64: 'cG5n' },
      { name: 'b.jpg', mimeType: 'image/jpeg', dataBase64: 'anBn' },
      { name: 'c.webp', mimeType: 'image/webp', dataBase64: 'd2VicA==' },
      { name: 'd.gif', mimeType: 'image/gif', dataBase64: 'Z2lm' }
    ])
  })

  it('rejects non-image files on Gemini Web without reading bytes and localizes the chip reason', async () => {
    const originalLocale = usePrefsStore.getState().locale
    usePrefsStore.setState({ locale: 'en' })
    try {
      const changed = vi.fn()
      const draft = createAttachmentDraft(changed, undefined, [], () => 'gemini-web')
      const pdf = new File(['%PDF'], 'report.pdf', { type: 'application/pdf' })
      const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' })
      const svg = new File(['<svg/>'], 'icon.svg', { type: 'image/svg+xml' })
      const spies = [pdf, txt, svg].map((f) => vi.spyOn(f, 'arrayBuffer'))

      await draft.add([pdf, txt, svg])

      expect(spies.every((spy) => !spy.mock.calls.length)).toBe(true)
      const entries = changed.mock.lastCall![0]
      expect(entries.map((e: { status: string; reason?: string }) => [e.status, e.reason])).toEqual([
        ['unsupported', 'gemini-web-type'],
        ['unsupported', 'gemini-web-type'],
        ['unsupported', 'gemini-web-type']
      ])
      expect(draft.forSend()).toBeNull()
      expect(attachmentDraftModule.formatUnsupportedAttachmentReason('gemini-web-type')).toBe(
        'Gemini Web supports PNG, JPEG, WebP, and GIF images only'
      )
      usePrefsStore.setState({ locale: 'zh' })
      expect(attachmentDraftModule.formatUnsupportedAttachmentReason('gemini-web-type')).toBe(
        'Gemini 网页版仅支持 PNG、JPEG、WebP、GIF 图片'
      )
    } finally {
      usePrefsStore.setState({ locale: originalLocale })
    }
  })

  it('enforces Gemini Web 20 MB image size limit and 10-image count limit, promoting queued images on removal', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed, undefined, [], () => 'gemini-web')
    const huge = new File(['x'], 'huge.png', { type: 'image/png' })
    vi.spyOn(huge, 'size', 'get').mockReturnValue(20 * 1024 * 1024 + 1)
    const images = Array.from({ length: 11 }, (_, i) => new File(['img'], `img-${i}.png`, { type: 'image/png' }))

    await draft.add([huge, ...images])

    const entries = changed.mock.lastCall![0]
    expect(entries[0]).toMatchObject({ status: 'too-large' })
    expect(entries.slice(1, 11).every((e: { status: string }) => e.status === 'ready')).toBe(true)
    expect(entries[11]).toMatchObject({ status: 'unsupported', reason: 'gemini-web-count' })
    expect(draft.forSend()).toBeNull()

    draft.remove(entries[0].file.id)
    draft.remove(entries[1].file.id)
    await draft.revalidate()
    expect(draft.forSend()).toHaveLength(10)
    expect(draft.forSend()?.at(-1)?.name).toBe('img-10.png')
  })

  it('revalidates staged attachments when the platform changes while keeping Orca unsupported', async () => {
    let platform: 'meta-muse' | 'gemini-web' | 'orca' = 'meta-muse'
    const changed = vi.fn()
    const draft = createAttachmentDraft(
      changed,
      () => (platform === 'orca' ? 'orca' : undefined),
      [],
      () => platform
    )
    await draft.add([
      new File(['pdf'], 'spec.pdf', { type: 'application/pdf' }),
      new File(['png'], 'pic.png', { type: 'image/png' })
    ])
    expect(draft.forSend()).toHaveLength(2)

    platform = 'gemini-web'
    await draft.revalidate()
    expect(changed.mock.lastCall![0][0]).toMatchObject({ status: 'unsupported', reason: 'gemini-web-type' })
    expect(draft.forSend()).toBeNull()

    platform = 'orca'
    await draft.revalidate()
    expect(changed.mock.lastCall![0].every((e: { status: string; reason?: string }) => e.status === 'unsupported' && e.reason === 'orca')).toBe(true)
    expect(draft.forSend()).toBeNull()
  })

  it('marks a non-empty file whose read yields empty base64 as empty without re-reading in a loop', async () => {
    const changed = vi.fn()
    const draft = createAttachmentDraft(changed, undefined, [], () => 'gemini-web')
    const file = new File(['non-empty-metadata'], 'hollow.png', { type: 'image/png' })
    let reads = 0
    vi.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
      reads++
      if (reads > 1) throw new Error('unexpected re-read after empty read result')
      return new ArrayBuffer(0)
    })

    await draft.add([file])
    await Promise.resolve()
    await Promise.resolve()

    expect(reads).toBe(1)
    expect(changed.mock.lastCall![0]).toMatchObject([{ status: 'empty', file: { name: 'hollow.png' } }])
    expect(draft.forSend()).toBeNull()
  })

  it('translates the standalone Gemini Web upload timeout notice in every desktop locale', () => {
    const originalLocale = usePrefsStore.getState().locale
    try {
      const standalone = 'Gemini 网页版图片上传超时，请检查网络或账号代理后重试'
      for (const locale of ['en', 'ja', 'es', 'ko', 'ca'] as const) {
        usePrefsStore.setState({ locale })
        const translated = desktopNotice(standalone)
        expect(translated).not.toBe(standalone)
        expect(translated).not.toContain('Gemini 网页版图片上传失败')
      }
    } finally {
      usePrefsStore.setState({ locale: originalLocale })
    }
  })
})

describe('Markdown inline parsing', () => {
  it('scans 64,000 unmatched opening brackets without rescanning for a closing bracket', () => {
    const markdown = (text: string) => renderToStaticMarkup(createElement(MarkdownText, { text }))
    markdown('**bold** [link](https://example.test)')
    const countCloseBracketSearches = (size: number) => {
      const unmatched = '['.repeat(size)
      const indexOfSpy = vi.spyOn(String.prototype, 'indexOf')
      let link: ReturnType<ReturnType<typeof createInlineLinkScanner>>
      let markup: string
      let closeSearches: number
      try {
        link = createInlineLinkScanner(unmatched)(0)
        markup = markdown(unmatched)
        closeSearches = indexOfSpy.mock.calls.filter((call) => call[0] === ']').length
      } finally {
        indexOfSpy.mockRestore()
      }
      return { link, markup, unmatched, closeSearches }
    }

    const small = countCloseBracketSearches(4_000)
    const large = countCloseBracketSearches(64_000)
    expect(large.link).toBeNull()
    expect(large.markup).toContain(large.unmatched)
    // Once no ']' exists, the scanner is exhausted in O(1) lookups regardless of size.
    expect(large.closeSearches).toBeLessThanOrEqual(4)
    expect(large.closeSearches).toBe(small.closeSearches)
  })

  it('preserves link and image rendering alongside code, emphasis, tables, lists and quotes', () => {
    const text = [
      '`[literal](https://literal.test)` and **[link](https://example.test)** and *italic* ~~strike~~',
      '`[` [outside](https://outside.test)',
      '',
      '![image](https://example.test/a.png) ![](https://example.test/b.png) []() [unfinished',
      'drop [[hatch_widget:hidden]] keep [[hatch_widget:unfinished',
      '',
      '| Heading |',
      '| --- |',
      '| table value |',
      '',
      '> quoted',
      '',
      '- listed',
      '',
      '```ts',
      'const val = 1',
      '```'
    ].join('\n')
    const markup = renderToStaticMarkup(createElement(MarkdownText, { text }))
    expect(markup).toContain('[literal](https://literal.test)')
    expect(markup).not.toContain('href="https://literal.test"')
    expect(markup).toContain('href="https://example.test"')
    expect(markup).toContain('href="https://outside.test"')
    expect(markup).toContain('>outside</a>')
    expect(markup).toContain('<strong')
    expect(markup).toContain('<em')
    expect(markup).toContain('<del')
    expect(markup).toContain('alt="image"')
    expect(markup).toContain('alt=""')
    expect(markup).toContain('[]() [unfinished')
    expect(markup).toContain('drop  keep [[hatch_widget:unfinished')
    expect(markup).toContain('<table')
    expect(markup).toContain('<blockquote')
    expect(markup).toContain('<ul')
    expect(markup).toContain('<code>const val = 1</code>')
  })
})
