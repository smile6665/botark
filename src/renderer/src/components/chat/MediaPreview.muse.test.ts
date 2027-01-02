import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { mergeIncomingReply, mergeReplyDelta } from '@/store/historyNormalizers'
import { historyRefreshCoordinator } from '@/store/historyRefresh'
import type { Bot, ChatMediaPart, ChatMessage } from '@/types'
import { MediaPreview, getMessageMedia, mediaPreviewLayout } from './MediaPreview'
import { MessageBubble } from './MessageBubble'
import { MessageList } from './MessageList'
import { forgetUpload, loadUpload } from './museUploadPreview'
import { voiceWidth } from './MuseVoiceBar'

it('renders cached Muse voice on the first frame only in the original account and session', async () => {
  const path = 'workspace/messages/voice.mp3'
  const key = JSON.stringify(['voice', 'muse-a', 'agent', 'session', path])
  const render = (accountId: string, sessionId: string) => renderToStaticMarkup(createElement(MediaPreview, {
    parts: [{ kind: 'file', path, mimeType: 'audio/mpeg' }], voiceTime: 123, accountId,
    scope: { agentId: 'agent', sessionId }
  }))
  await loadUpload(key, async () => 'data:audio/mpeg;base64,AA==')
  try {
    expect(render('muse-a', 'session')).toContain('<audio')
    const pending = render('muse-a', 'other')
    expect(pending).not.toContain('<audio')
    expect(pending).not.toContain('data:audio/mpeg;base64,AA==')
    expect(pending).toMatch(/aria-label="Play"|aria-label="播放"/)
    expect(pending).not.toContain('data-voice-arrival="waiting"')
    expect(render('muse-a', 'session')).not.toContain('data-voice-arrival')
    expect(render('muse-b', 'session')).not.toContain('<audio')
    expect(render('muse-b', 'session')).not.toContain('data:audio/mpeg;base64,AA==')
    expect(render('muse-b', 'session')).toMatch(/aria-label="Play"|aria-label="播放"/)
  } finally {
    forgetUpload(key)
  }
})

it('sizes incoming Muse voice bars by duration with a bounded width', () => {
  expect(voiceWidth(2)).toBeLessThan(voiceWidth(16))
  expect(voiceWidth(16)).toBeLessThan(voiceWidth(75))
  expect(voiceWidth(3600)).toBe(voiceWidth(90))
  expect(voiceWidth(NaN)).toBe(voiceWidth(0))
})

it('shows historical Muse voice bars with user text on the first frame after the preview cache expires', () => {
  const bot = {
    id: 'bot_muse', name: 'Muse', emoji: '', description: '', platformId: 'meta-muse',
    groupId: 'g', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', activeSessionId: 'sess_voice',
    memory: [], notes: '', createdAt: 1, unread: 0
  } as Bot
  const createdAt = Date.now() - 3_600_000
  const user: ChatMessage = {
    id: 'u1', botId: bot.id, accountId: 'acc_muse', role: 'user', text: '今晚吃什么', createdAt
  }
  const voice: ChatMessage = {
    id: 'b1', botId: bot.id, accountId: 'acc_muse', role: 'bot', text: '', createdAt: createdAt + 1000,
    media: [{ kind: 'file', path: 'workspace/messages/voice.mp3', mimeType: 'audio/mpeg', name: 'voice.mp3' }]
  }
  const html = [user, voice].map((message) => renderToStaticMarkup(createElement(MessageBubble, {
    bot, message, isFirstInRun: true, isLastInRun: true
  }))).join('')
  expect(html).toContain('今晚吃什么')
  expect(html).toMatch(/aria-label="Play"|aria-label="播放"/)
  expect(html).not.toContain('data-voice-arrival="waiting"')
  expect(html).not.toContain('Loading preview')
})

it('does not fade the transcript when opening or switching chats', () => {
  const bot = {
    id: 'bot_muse', name: 'Muse', emoji: '', description: '', platformId: 'meta-muse',
    groupId: 'g', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', activeSessionId: 'sess_text',
    memory: [], notes: '', createdAt: 1, unread: 0
  } as Bot
  const html = renderToStaticMarkup(createElement(MessageList, {
    bot,
    messages: [{ id: 'u1', botId: bot.id, accountId: 'acc_muse', role: 'user', text: '普通文字对话', createdAt: 1 }],
    accounts: [{ id: 'acc_muse', platformId: 'meta-muse', displayName: 'Muse', handle: '', status: 'online' }],
    typing: false,
    onRetry: () => undefined
  }))
  expect(html).toContain('普通文字对话')
  expect(html).not.toContain('animate-pane-in')
})

it('only replaces native audio controls for incoming Muse voice previews', () => {
  const parts: ChatMediaPart[] = [{ kind: 'file', path: 'data:audio/mpeg;base64,AA==', mimeType: 'audio/mpeg' }]
  const render = (voiceTime?: number) => renderToStaticMarkup(createElement(MediaPreview, { parts, voiceTime }))
  expect(render(123)).toContain('type="range"')
  expect(render(123)).not.toContain('<audio controls')
  expect(render()).toContain('<audio controls')
})

const PNG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII='

describe('Muse generated image deduplication & card layout (#169)', () => {
  it('deduplicates message media and inline workspace markdown pointing to the same generated image', () => {
    const media: ChatMediaPart[] = [
      { kind: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=old&se=1', name: 'park.png', imageId: 'img_1' },
      { kind: 'image', path: '/home/muse/workspace/generated/park.png', imageId: 'img_1' },
      { kind: 'image', path: 'workspace/generated/park-2.png', name: 'park-2.png', imageId: 'img_2' }
    ]
    const parts = getMessageMedia({
      role: 'bot',
      media,
      text: '公园的照片\n![公园的照片](/fs/raw/workspace/generated/park.png)'
    })
    expect(parts.map((p) => p.path)).toEqual(['workspace/generated/park.png', 'workspace/generated/park-2.png'])
    expect(getMessageMedia({ role: 'user', media, text: '' })).toEqual([])
    const upload = { role: 'user' as const, media: media.slice(0, 1), text: '' }
    expect(getMessageMedia(upload, true)).toEqual(upload.media)
    expect(getMessageMedia({ ...upload, attachments: [
      { id: 'a', name: 'park.png', mimeType: 'image/png', dataBase64: 'AAAA', size: 3 }
    ] }, true)).toEqual([])
  })

  it('preserves video/audio kind when inline workspace markdown repeats an AV path', () => {
    const merged = getMessageMedia({
      role: 'bot',
      media: [{ kind: 'file', path: 'workspace/video-projects/p1/clip.mp4', name: '橘猫', mimeType: 'video/mp4' }],
      text: '做好了\n![橘猫](workspace/video-projects/p1/clip.mp4)'
    })
    expect(merged).toMatchObject([
      { kind: 'file', path: 'workspace/video-projects/p1/clip.mp4', name: '橘猫', mimeType: 'video/mp4' }
    ])

    const markdownOnly = getMessageMedia({
      role: 'bot',
      text: '![音频](workspace/audio-projects/p1/voice.mp3)'
    })
    expect(markdownOnly).toMatchObject([{ kind: 'file', path: 'workspace/audio-projects/p1/voice.mp3' }])
  })

  it('ignores markdown image syntax inside fenced code blocks and inline code spans', () => {
    const text = [
      'Inline example `![inline](workspace/inline.png)` and ``![double](workspace/double.png)``.',
      'Unmatched ` backtick on one line does not hide real images below.',
      '',
      '```markdown',
      '![fenced](workspace/fenced.png)',
      '```',
      '',
      '~~~md',
      '![tilde](workspace/tilde.png)',
      '~~~',
      '',
      '![real](workspace/real.png)',
      '',
      '```',
      '![unclosed-streaming](workspace/streaming.png)'
    ].join('\n')
    const parts = getMessageMedia({ role: 'bot', text })
    expect(parts.map((p) => p.path)).toEqual(['workspace/real.png'])
  })

  it('collapses duplicate Muse fs/raw and workspace paths across streaming deltas and final history replies', () => {
    const bot = { id: 'bot_muse', selectedAgentId: undefined }
    const base: ChatMessage = {
      id: 'm1', botId: bot.id, accountId: 'acc_muse', role: 'bot', text: 'Magic，生成好了。', createdAt: 1,
      media: [{ kind: 'image', path: 'https://muse.ai/fs/raw/workspace/park.png?sig=1&se=1', imageId: 'img_1', name: 'park.png' }]
    }
    const viaDelta = mergeReplyDelta(base, {
      text: 'Magic，生成好了。',
      media: [{ kind: 'image', path: '/home/muse/workspace/park.png', mimeType: 'image/png' }]
    }, false)
    expect(viaDelta.media).toEqual([
      { kind: 'image', path: 'workspace/park.png', name: 'park.png', imageId: 'img_1', mimeType: 'image/png' }
    ])
    const viaFinal = mergeIncomingReply(viaDelta, {
      id: 'm1', conversationId: bot.id, accountId: 'acc_muse', text: 'Magic，生成好了。', createdAt: 2,
      media: [{ kind: 'image', path: '/fs/raw/workspace/park.png', imageId: 'img_1', mimeType: 'image/png' }]
    }, bot, false)
    expect(viaFinal.media).toHaveLength(1)
    expect(viaFinal.media?.[0]?.path).toBe('workspace/park.png')
  })

  it('shrink-wraps single and multiple image cards instead of stretching to bubble width', () => {
    const single = mediaPreviewLayout([{ kind: 'image', path: 'workspace/park.png' }])
    expect(single.allImages).toBe(false)
    expect(single.listClassName).toContain('w-fit')
    expect(single.listClassName).toContain('items-start')
    expect(single.itemClassName({ kind: 'image', path: 'workspace/park.png' })).toContain('w-fit')
    expect(single.itemClassName({ kind: 'image', path: 'workspace/park.png' })).toContain('justify-self-start')

    const pair = mediaPreviewLayout([
      { kind: 'image', path: 'workspace/park.png' },
      { kind: 'image', path: 'workspace/park-2.png' }
    ])
    expect(pair.allImages).toBe(true)
    expect(pair.listClassName).toContain('w-fit')
    expect(pair.listClassName).toContain('grid-cols-2')

    const html = renderToStaticMarkup(
      createElement(MediaPreview, {
        parts: [{ kind: 'image', path: PNG_DATA, name: 'park.png', mimeType: 'image/png' }]
      })
    )
    expect(html).toContain('w-fit max-w-[78%]')
    expect(html).toContain('block w-fit max-w-full cursor-zoom-in')
    expect(html).not.toContain('block w-full cursor-zoom-in')
  })

  it('renders only one image in MessageBubble when duplicate representations are present', () => {
    const message: ChatMessage = {
      id: 'm1',
      botId: 'bot_muse',
      accountId: 'acc_muse',
      role: 'bot',
      text: '公园的照片',
      createdAt: 1,
      media: [
        { kind: 'image', path: PNG_DATA, name: 'park.png', mimeType: 'image/png', imageId: 'img_same' },
        { kind: 'image', path: 'workspace/park.png', name: 'park.png', mimeType: 'image/png', imageId: 'img_same' }
      ]
    }
    const html = renderToStaticMarkup(
      createElement(MessageBubble, { message, isFirstInRun: true, isLastInRun: true })
    )
    expect(html.match(/<img\b/g), html).toHaveLength(1)
  })
})

describe('Muse generated image rendering after history rehydration (#173)', () => {
  it('reuses a pending upload and renders the cached image on the first frame after switching back', async () => {
    const path = 'workspace/user/media_library/image/image-aac06f6e.png'
    const key = JSON.stringify(['acc_muse', 'sess_1', path])
    const bot = { id: 'bot_muse', platformId: 'meta-muse', activeSessionId: 'sess_1' } as Bot
    const message: ChatMessage = {
      id: 'muse_user_cached', botId: bot.id, accountId: 'acc_muse', role: 'user',
      text: '这是什么软件[image:image/png ' + path + ']', createdAt: 1
    }
    const render = () => renderToStaticMarkup(createElement(MessageBubble, {
      bot, message, isFirstInRun: true, isLastInRun: true
    }))
    expect(render()).not.toContain(path)
    const fetch = vi.fn(async () => PNG_DATA)
    await Promise.all([loadUpload(key, fetch), loadUpload(key, fetch)])
    expect(fetch).toHaveBeenCalledTimes(1)
    const html = render()
    expect(html).toContain('这是什么软件')
    expect(html).not.toContain('[image:')
    expect(html).toContain(PNG_DATA)
    expect(renderToStaticMarkup(createElement(MessageBubble, {
      bot: { ...bot, activeSessionId: 'other' }, message, isFirstInRun: true, isLastInRun: true
    }))).not.toContain(PNG_DATA)
    forgetUpload(key)
  })

  afterEach(() => {
    flushWorkspacePersistence()
    historyRefreshCoordinator.clear()
    vi.unstubAllGlobals()
  })

  it('renders exactly one shrink-wrapped image across both turn bubbles after a history poll', async () => {
    const bot: Bot = {
      id: 'bot_muse', name: 'Muse', emoji: '', description: '', platformId: 'meta-muse',
      groupId: 'g', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', activeSessionId: 'sess_1',
      memory: [], notes: '', createdAt: 1, unread: 0
    }
    const now = Date.now()
    const card: ChatMediaPart = { kind: 'image', path: PNG_DATA, name: 'puppy.png', mimeType: 'image/png', imageId: 'puppy_1' }
    useBotStore.setState({
      bots: [bot],
      accounts: { acc_muse: { id: 'acc_muse', platformId: 'meta-muse', displayName: 'Muse', handle: '', status: 'online' } },
      messages: {
        [bot.id]: [
          { id: 'muse_user_u1', botId: bot.id, accountId: 'acc_muse', role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now, delivery: 'sent' },
          { id: 'muse_native_a1', botId: bot.id, accountId: 'acc_muse', role: 'bot', text: '生成好了，Magic。', createdAt: now + 100 },
          { id: 'muse_native_a2', botId: bot.id, accountId: 'acc_muse', role: 'bot', text: '小狗在草坪上', createdAt: now + 200, media: [card] }
        ]
      },
      selectedBotId: bot.id
    })
    const renderBubbles = () => (useBotStore.getState().messages[bot.id] ?? [])
      .filter((m) => m.role === 'bot')
      .map((m) => renderToStaticMarkup(createElement(MessageBubble, { bot, message: m, isFirstInRun: true, isLastInRun: true })))

    const beforePoll = renderBubbles()
    expect(beforePoll.join('').match(/<img\b/g)).toHaveLength(1)

    vi.stubGlobal('window', {
      electron: {
        muse: {
          loadSessionHistory: vi.fn().mockResolvedValue([
            { id: 'muse_user_u1', role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now },
            { id: 'muse_native_a1', role: 'bot', text: '生成好了，Magic。', createdAt: now + 100, media: [card] },
            { id: 'muse_native_a2', role: 'bot', text: '小狗在草坪上', createdAt: now + 200 }
          ])
        }
      }
    })
    await useBotStore.getState().refreshBotHistory(bot.id, { reason: 'poll' })

    const afterPoll = renderBubbles()
    expect(afterPoll.join('').match(/<img\b/g)).toHaveLength(1)
    expect(afterPoll.join('')).toContain('w-fit max-w-[78%]')
  })
})
