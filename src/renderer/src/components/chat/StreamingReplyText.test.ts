import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { StreamingReplyText } from './StreamingReplyText'

describe('StreamingReplyText', () => {
  it('renders the full reply without a caret once streaming has finished', () => {
    const html = renderToStaticMarkup(createElement(StreamingReplyText, { text: 'Hello Muse', streaming: false }))
    expect(html).toContain('Hello Muse')
    expect(html).not.toContain('stream-caret')
  })

  it('marks a live Muse reply with a caret so token growth stays visible', () => {
    const html = renderToStaticMarkup(createElement(StreamingReplyText, { text: 'Hello', streaming: true }))
    expect(html).toContain('Hello')
    expect(html).toContain('stream-caret')
  })
})
