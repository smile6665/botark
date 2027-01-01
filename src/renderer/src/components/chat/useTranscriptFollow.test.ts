import { allNodes, type TestNode } from '@/components/peers/fakeDom.testkit'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JumpToLatest, ReadUpToHere } from './JumpToLatest'
import { arrivedAfter, firstUnreadId, useTranscriptFollow, type FollowItem, type TranscriptFollow } from './useTranscriptFollow'

const item = (id: string, counts = true): FollowItem => ({ id, counts })

describe('what is new', () => {
  it('compares ids, so a full transcript that drops its oldest message still counts', () => {
    expect(arrivedAfter([item('2'), item('3'), item('4')], '3').map((entry) => entry.id)).toEqual(['4'])
    expect(arrivedAfter([item('8')], '3')).toEqual([])
    expect(arrivedAfter([item('1')], undefined)).toEqual([])
  })

  it('finds the first unread message from someone else', () => {
    const messages = [{ id: 'a', at: 1, direction: 'in' }, { id: 'b', at: 5, direction: 'out' }, { id: 'c', at: 6, direction: 'in' }] as const
    expect(firstUnreadId(messages, 2)).toBe('c')
    expect(firstUnreadId(messages, 9)).toBeUndefined()
    expect(firstUnreadId(messages, undefined)).toBeUndefined()
  })
})

describe('following a transcript', () => {
  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = []
    observed: unknown[] = []
    disconnected = false
    constructor(readonly callback: () => void) {
      FakeResizeObserver.instances.push(this)
    }
    observe(target: unknown) {
      this.observed.push(target)
    }
    unobserve() {}
    disconnect() {
      this.disconnected = true
    }
  }

  let container: TestNode
  let root: Root
  let mounted = false
  let follow: TranscriptFollow<HTMLElement>
  const view = { scrollHeight: 1000, scrollTop: 0, clientHeight: 400, scrollTo: vi.fn() }

  function Harness({ items, lastIsMine }: { items: FollowItem[]; lastIsMine: boolean }) {
    follow = useTranscriptFollow<HTMLElement>({ items, lastIsMine })
    follow.ref.current = view as unknown as HTMLElement
    return null
  }
  const show = (items: FollowItem[], lastIsMine = false) => act(async () => {
    mounted = true
    root.render(createElement(Harness, { items, lastIsMine }))
  })
  const scrollTo = (top: number) => act(async () => {
    view.scrollTop = top
    follow.onScroll()
  })

  beforeEach(() => {
    view.scrollTop = 0
    view.scrollHeight = 1000
    view.scrollTo.mockClear()
    FakeResizeObserver.instances.length = 0
    container = document.createElement('div') as unknown as TestNode
    root = createRoot(container as unknown as Element)
  })
  afterEach(async () => {
    if (mounted) await act(async () => { root.unmount() })
    mounted = false
    vi.unstubAllGlobals()
  })

  it('stays at the end while the reader is there', async () => {
    await show([item('1')])
    await show([item('1'), item('2')])
    expect(view.scrollTop).toBe(1000)
    expect(follow).toMatchObject({ away: false, unseen: 0 })
  })

  it('stays put further up, counts others, and marks where reading stopped', async () => {
    await show([item('1')])
    await scrollTo(100)
    await show([item('1'), item('2'), item('notice', false)])
    await show([item('1'), item('2'), item('notice', false), item('3')])
    expect(view.scrollTop).toBe(100)
    expect(follow).toMatchObject({ away: true, unseen: 2, markerId: '2' })

    await act(async () => { follow.jumpToLatest() })
    expect(view.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1000 }))
    expect(follow.unseen).toBe(0)
    await scrollTo(600)
    expect(follow.away).toBe(false)
  })

  it('goes to the end for the reader’s own message', async () => {
    await show([item('1')])
    await scrollTo(100)
    await show([item('1'), item('mine', false)], true)
    expect(view.scrollTop).toBe(1000)
    expect(follow).toMatchObject({ away: false, unseen: 0, markerId: undefined })
  })

  it('re-pins when content grows while following, and leaves a scrolled-up reader alone', async () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const child = {}
    Object.assign(view, { children: [child] })
    try {
      await show([item('1')])
      const observer = FakeResizeObserver.instances.at(-1)!
      expect(observer.observed).toEqual([view, child])

      // A late-loading image or a narrower window grows scrollHeight without a scroll event.
      view.scrollTop = 600
      view.scrollHeight = 1400
      await act(async () => { observer.callback() })
      expect(view.scrollTop).toBe(1400)
      expect(follow.away).toBe(false)

      // The same growth while reading further up must not yank the view down.
      await scrollTo(100)
      view.scrollHeight = 1800
      await act(async () => { observer.callback() })
      expect(view.scrollTop).toBe(100)
      expect(follow.away).toBe(true)
    } finally {
      delete (view as Record<string, unknown>).children
    }
  })

  it('disconnects its resize observer on unmount', async () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    await show([item('1')])
    const observer = FakeResizeObserver.instances.at(-1)!
    expect(observer.disconnected).toBe(false)
    mounted = false
    await act(async () => { root.unmount() })
    expect(observer.disconnected).toBe(true)
  })

  it('draws a button with the count and a line above unread messages', async () => {
    const onClick = vi.fn()
    await act(async () => { root.render(createElement(JumpToLatest, { unseen: 3, onClick })) })
    const button = allNodes(container).find((node) => node.nodeName === 'BUTTON')!
    expect(button.attributes['aria-label']).toBe('3 new messages')
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(renderToStaticMarkup(createElement(ReadUpToHere))).toContain('data-read-marker')
  })
})
