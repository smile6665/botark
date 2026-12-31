import { describe, expect, it } from 'vitest'
import {
  historyAssistants,
  historyAssistantsAfterTurn,
  parseHistoryTranscript,
  parseMediaParts,
  parseMuseTimestampMs,
  parseRichWidgets
} from './chat'
import { normalizeMuseFsPath, sniffImageMimeFromBytes } from './fs'
import { cleanSidebarError, isIncompatibleApiError } from '../../renderer/src/lib/sidebarCompat'

it('restores Muse inline upload markers when switching conversations', () => {
  const path = 'workspace/user/media_library/image/image-aac06f6e.png'
  const marker = `[image:image/png ${path}]`
  const rows = parseHistoryTranscript({ events: [
    '这是什么软件' + marker, marker + '[image:image/jpeg workspace/b.jpg]', '[image:image/png note.txt]'
  ].map((display_text, i) => ({ event_name: 'message.user', message_id: 'u' + i, payload: { display_text } })) })
  expect(rows.map(row => [row.text, row.media?.map(image => image.path)])).toEqual([
    ['这是什么软件', [path]], ['', [path, 'workspace/b.jpg']], ['[image:image/png note.txt]', undefined]
  ])
})

it('extracts individual workspace images, preserving inline captions and clearing old labels', () => {
  const event = (message_id: string, display_text: string) => ({
    event_name: 'message.user', message_id, payload: { display_text }
  })
  const rows = parseHistoryTranscript({ events: [
    event('a', '![a](workspace/a.png) ![b](workspace/b.png)'),
    event('b', '看图 ![a](workspace/a.png)'),
    event('c', '[photo.png]'),
    event('c', 'https://muse.ai/fs/raw/workspace/photo.png?sig=123')
  ] })
  expect(rows.map(row => [row.text, row.media?.map(image => image.path)])).toEqual([
    ['', ['workspace/a.png', 'workspace/b.png']], ['看图', ['workspace/a.png']], ['', ['workspace/photo.png']]
  ])
})

it('keeps Muse user uploads as images across history refresh without losing captions', () => {
  const path = 'workspace/user/files/photo.png'
  const items = [{ type: 'image', filename: 'photo.png', path }]
  const rows = parseHistoryTranscript({ events: [
    { event_name: 'message.user', message_id: 'a', payload: { display_text: path } },
    { event_name: 'message.user', message_id: 'b', payload: { items, display_text: '看看这个' } },
    { event_name: 'message.user', message_id: 'c', payload: { items } },
    { event_name: 'message.user', message_id: 'd', payload: { display_text: '解释一下 ' + path } }
  ] })
  expect(rows.map(row => [row.text, row.media?.map(image => image.path)])).toEqual([
    ['', [path]], ['看看这个', [path]], ['', [path]], ['解释一下 ' + path, undefined]
  ])
})

describe('normalizeMuseFsPath', () => {
  it('normalizes raw, prefixed, URL, and VM home paths', () => {
    expect(normalizeMuseFsPath('workspace/out.png')).toBe('workspace/out.png')
    expect(normalizeMuseFsPath('/workspace/out.png')).toBe('workspace/out.png')
    expect(normalizeMuseFsPath('/fs/raw/workspace/out.png')).toBe('workspace/out.png')
    expect(normalizeMuseFsPath('https://muse.ai/fs/raw/workspace/panda%20tea.png?v=2')).toBe(
      'workspace/panda tea.png'
    )
    expect(normalizeMuseFsPath('/home/muse/workspace/images/panda.png')).toBe('workspace/images/panda.png')
  })

  it('rejects traversal segments', () => {
    expect(() => normalizeMuseFsPath('workspace/../secret.txt')).toThrow()
    expect(() => normalizeMuseFsPath('')).toThrow()
  })
})

describe('sniffImageMimeFromBytes', () => {
  it('detects png, jpeg, gif, webp, and svg magic headers', () => {
    expect(sniffImageMimeFromBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
    expect(sniffImageMimeFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffImageMimeFromBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('image/gif')
    expect(
      sniffImageMimeFromBytes(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))
    ).toBe('image/webp')
    expect(sniffImageMimeFromBytes(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe(
      'image/svg+xml'
    )
  })
})

describe('parseMediaParts', () => {
  it('keeps non-string wire values out of paths and labels', () => {
    expect(parseMediaParts({
      attachments: [
        { type: 'file_ref', path: 42 },
        { type: 'file_ref', path: 'workspace/report.txt', filename: 42 }
      ]
    })).toMatchObject([{ path: 'workspace/report.txt', name: 'report.txt' }])
  })

  it('extracts images from transcript content, attachments, tool results, and inline markdown', () => {
    const fakePngB64 = 'iVBORw0KGgo' + 'A'.repeat(64)
    const parts = parseMediaParts({
      display_text: '做好了，四川味儿拉满！\n![熊猫](workspace/inline/panda.png)',
      attachments: [
        { type: 'file_ref', path: '/home/muse/workspace/generated/tea.png', mime_type: 'image/png', filename: 'tea.png' }
      ],
      result: {
        file_paths: ['/fs/raw/workspace/generated/bowl.webp']
      },
      transcript: {
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: fakePngB64 } },
              { type: 'tool_result', content: '{"output_path":"workspace/generated/from_tool.png"}' }
            ]
          }
        ]
      }
    })

    const paths = parts.map((p) => p.path)
    expect(paths).toContain('workspace/generated/tea.png')
    expect(paths).toContain('workspace/generated/bowl.webp')
    expect(paths).toContain('workspace/generated/from_tool.png')
    expect(paths).toContain('workspace/inline/panda.png')
    expect(paths.some((p) => p.startsWith('data:image/png;base64,'))).toBe(true)
    expect(parts.every((p) => p.kind === 'image')).toBe(true)
  })

  describe('video widgets listing data.videos[]', () => {
    const video = {
      byte_len: 4389473,
      duration_ms: 5000,
      label: '橘猫在窗台上晒太阳',
      mime: 'video/mp4',
      missing: false,
      path: 'sandbox://workspace/video-projects/proj-test-0001/media-generation-orange-cat-0.mp4'
    }

    const expectSingleRealVideo = (parts: ReturnType<typeof parseMediaParts>) => {
      expect(parts).toHaveLength(1)
      expect(parts[0]).toMatchObject({ kind: 'file', name: '橘猫在窗台上晒太阳', mimeType: 'video/mp4' })
      expect(parts[0]!.path).toContain('workspace/video-projects/proj-test-0001/media-generation-orange-cat-0.mp4')
      expect(parts.some((p) => p.path.startsWith('muse-artifact://'))).toBe(false)
    }

    it('uses the real workspace path instead of a title-only placeholder', () => {
      expectSingleRealVideo(parseMediaParts({
        type: 'video',
        id: 'widget-test-0001',
        display_text: '橘猫在窗台上晒太阳',
        data: { fallback_text: '![橘猫在窗台上晒太阳](sandbox://workspace/video-projects/proj-test-0001/media-generation-orange-cat-0.mp4)', videos: [video] }
      }))
    })

    it('also reads videos nested under payload.data on the raw event envelope', () => {
      expectSingleRealVideo(parseMediaParts({
        type: 'video',
        id: 'widget-test-0001',
        display_text: '橘猫在窗台上晒太阳',
        payload: { data: { videos: [video] } }
      }))
    })

    it('keeps the placeholder when the widget lists no file paths', () => {
      expect(parseMediaParts({ type: 'video', id: 'widget-test-0001', display_text: '橘猫在窗台上晒太阳' }))
        .toMatchObject([{ path: 'muse-artifact://widget-test-0001' }])
    })

    it('extracts videos from widgets[] at depth 2 without emitting a placeholder', () => {
      expectSingleRealVideo(parseMediaParts({
        widgets: [{ kind: 'video', widget_id: 'widget-test-0001', data: { videos: [video] } }]
      }))
    })

    it('keeps the placeholder when a transcript content widget sits at the depth cutoff', () => {
      const parts = parseMediaParts({
        transcript: {
          messages: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'video',
                  id: 'widget-deep-0001',
                  display_text: '橘猫在窗台上晒太阳',
                  data: { videos: [video] }
                }
              ]
            }
          ]
        }
      })
      expect(parts).toMatchObject([{ kind: 'file', path: 'muse-artifact://widget-deep-0001' }])
    })

    it('keeps the placeholder when nested payload.data.videos[] sits beyond the depth budget', () => {
      const parts = parseMediaParts({
        data: {
          widgets: [
            {
              kind: 'video',
              id: 'widget-deep-0002',
              payload: { data: { videos: [video] } }
            }
          ]
        }
      })
      expect(parts).toMatchObject([{ kind: 'file', path: 'muse-artifact://widget-deep-0002' }])
    })

    it('preserves video and audio kind when inline markdown repeats the workspace path without sandbox://', () => {
      const mp4Path = 'workspace/video-projects/proj-test-0001/media-generation-orange-cat-0.mp4'
      for (const mdUrl of [mp4Path, `/fs/raw/${mp4Path}`, `/home/muse/${mp4Path}`]) {
        const parts = parseMediaParts({
          type: 'video',
          id: 'widget-test-0001',
          display_text: `橘猫在窗台上晒太阳\n![橘猫在窗台上晒太阳](${mdUrl})`,
          data: { videos: [video] }
        })
        expectSingleRealVideo(parts)
      }

      const audioParts = parseMediaParts({
        type: 'audio',
        id: 'widget-audio-0001',
        display_text: '![录音](workspace/audio-projects/proj-1/clip.mp3)',
        data: {
          audios: [{ path: 'sandbox://workspace/audio-projects/proj-1/clip.mp3', mime: 'audio/mpeg', label: '录音' }]
        }
      })
      expect(audioParts).toHaveLength(1)
      expect(audioParts[0]).toMatchObject({
        kind: 'file',
        path: 'workspace/audio-projects/proj-1/clip.mp3',
        name: '录音',
        mimeType: 'audio/mpeg'
      })
    })

    it('resolves singular Muse audio widgets without a placeholder', () => {
      const path = 'sandbox://workspace/audio/voice.mp3'
      const original = 'https://muse.ai/audio/voice.mp3'
      for (const audio of [{ path, variants: { original } }, { variants: { original } }]) {
        const parts = parseMediaParts({
          kind: 'audio', id: 'widget-id', display_text: 'Voice message',
          data: { audio: { ...audio, mime: 'audio/mpeg' } }
        })
        expect(parts).toMatchObject([{
          kind: 'file', path: audio.path ? 'workspace/audio/voice.mp3' : original, mimeType: 'audio/mpeg'
        }])
      }
    })

    it('uses voice audio URLs instead of a placeholder artifact', () => {
      const url = 'https://muse.ai/audio/clip.mp3?sig=test'
      expect(parseMediaParts({ type: 'voice', audio_url: url })).toMatchObject([{ kind: 'file', path: url }])
      for (const data of [{ audio_url: url }, { audioUrl: url }]) {
        expect(parseMediaParts({ type: 'audio', display_text: 'Voice message', data }))
          .toMatchObject([{ kind: 'file', path: url }])
      }
    })

    it('preserves mime-typed video kind when inline markdown uses an extensionless workspace path', () => {
      const parts = parseMediaParts({
        type: 'video',
        id: 'widget-test-0002',
        display_text: '![橘猫](workspace/video-projects/proj-test-0001/final)',
        data: {
          videos: [{ path: 'sandbox://workspace/video-projects/proj-test-0001/final', mime: 'video/mp4', label: '橘猫' }]
        }
      })
      expect(parts).toHaveLength(1)
      expect(parts[0]).toMatchObject({
        kind: 'file',
        path: 'workspace/video-projects/proj-test-0001/final',
        mimeType: 'video/mp4'
      })
    })

    it('keeps markdown-only workspace video and audio references as file parts for AV preview', () => {
      const parts = parseMediaParts({
        display_text: '![视频](workspace/generated/clip.mp4)\n![音频](/fs/raw/workspace/generated/voice.mp3)'
      })
      expect(parts).toMatchObject([
        { kind: 'file', path: 'workspace/generated/clip.mp4', name: '视频' },
        { kind: 'file', path: 'workspace/generated/voice.mp3', name: '音频' }
      ])
    })
  })

  it('does not duplicate images from shopping or image_options rich widgets', () => {
    const parts = parseMediaParts({
      widgets: [
        {
          kind: 'shopping_cart',
          widget_id: 'w1',
          data: {
            items: [{ id: '1', name: 'Tea', quantity: 1, image_url: 'https://cdn.example.com/tea.png' }]
          }
        },
        {
          kind: 'image_options',
          widget_id: 'w2',
          data: {
            images: [{ path: 'workspace/opt1.png' }]
          }
        }
      ]
    })
    expect(parts).toEqual([])
  })

  it('deduplicates the same generated image across tool paths, fs/raw URLs, signed URLs, and inline markdown (#169)', () => {
    const parts = parseMediaParts({
      display_text: '公园的照片\n![公园的照片](/fs/raw/workspace/generated/park.png)',
      attachments: [
        { type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=abc&expires=999', image_id: 'img_park' }
      ],
      images: [
        { path: '/home/muse/workspace/generated/park.png', image_id: 'img_park' },
        { path: '/home/muse/workspace/generated/park_night.png', image_id: 'img_park_night' }
      ],
      result: { output_path: 'workspace/generated/park.png' }
    })
    expect(parts.map((p) => [p.path, p.imageId])).toEqual([
      ['workspace/generated/park.png', 'img_park'],
      ['workspace/generated/park_night.png', 'img_park_night']
    ])
  })

  it('does not copy earlier assistant messages media out of a shared transcript snapshot (#169)', () => {
    const parts = parseMediaParts({
      message_id: 'msg_2',
      transcript: {
        messages: [
          {
            role: 'assistant',
            message_id: 'msg_1',
            content: [{ type: 'image', path: 'workspace/generated/first.png' }]
          },
          {
            role: 'assistant',
            message_id: 'msg_2',
            content: [{ type: 'image', path: 'workspace/generated/second.png' }]
          }
        ]
      }
    })
    expect(parts.map((p) => p.path)).toEqual(['workspace/generated/second.png'])
  })

  it('does not emit both a muse-artifact URI and a workspace path when an outer artifact ID wraps a nested file_ref/source (#173)', () => {
    const parts = parseMediaParts({
      presentations: [
        {
          kind: 'artifact',
          artifact_id: 'art_puppy',
          data: {
            title: '小狗在草坪上',
            mime_type: 'image/png',
            file_ref: { path: '/home/muse/workspace/generated/puppy.png' }
          }
        }
      ],
      attachments: [
        { type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=hist&se=1' }
      ]
    })
    expect(parts.map((p) => p.path)).toEqual(['workspace/generated/puppy.png'])
  })

  it('falls back to nested data objects when outer source, file_ref, or artifact fields are primitives (#173)', () => {
    for (const key of ['source', 'file_ref', 'artifact'] as const) {
      const nested =
        key === 'source'
          ? { source: { media_type: 'image/png', path: 'workspace/generated/puppy.png' } }
          : key === 'file_ref'
            ? { file_ref: { path: 'workspace/generated/puppy.png' } }
            : { artifact: { path: 'workspace/generated/puppy.png' } }
      const parts = parseMediaParts({
        presentations: [
          {
            kind: 'artifact',
            artifact_id: 'art_puppy',
            source: 'web',
            file_ref: 'none',
            artifact: 'none',
            data: { title: '小狗在草坪上', mime_type: 'image/png', ...nested }
          }
        ]
      })
      expect(parts.map((p) => p.path), key).toEqual(['workspace/generated/puppy.png'])
    }
  })
})

describe('history media stitching', () => {
  it('uses text blocks when the assistant content is an array', () => {
    const [reply] = parseHistoryTranscript({
      messages: [{
        id: 'a1',
        role: 'assistant',
        display_text: { unexpected: true },
        content: [{ type: 'text', text: 'First paragraph' }, { type: 'markdown', markdown: 'Second paragraph' }]
      }]
    })
    expect(reply?.text).toBe('First paragraph\n\nSecond paragraph')
  })

  it('attaches preceding tool images to assistant rows in historyAssistants and parseHistoryTranscript', () => {
    const rawHistory = {
      ok: true,
      result: {
        chat_events: [
          {
            event_name: 'message.user',
            message_id: 'u1',
            occurred_at_ms: 1000,
            payload: { display_text: '随机生成一个慌撒子嘛主题图片' }
          },
          {
            event_name: 'tool_call.completed',
            occurred_at_ms: 1500,
            payload: {
              name: 'generate_image',
              result: { output_path: '/home/muse/workspace/generated/sichuan_tea.png' }
            }
          },
          {
            event_name: 'delta.message_done',
            message_id: 'a1',
            occurred_at_ms: 2000,
            payload: {
              status: 'completed',
              display_text: '做好了，四川味儿拉满：慌里慌张的小哥端着盖碗茶，旁边熊猫稳如泰山。'
            }
          },
          {
            event_name: 'message.assistant',
            message_id: 'a1',
            occurred_at_ms: 2100,
            payload: {
              display_text: '做好了，四川味儿拉满：慌里慌张的小哥端着盖碗茶，旁边熊猫稳如泰山。',
              attachments: [{ path: 'workspace/generated/sichuan_tea_v2.png', mime_type: 'image/png' }]
            }
          }
        ]
      }
    }

    const assistants = historyAssistants(rawHistory)
    expect(assistants.length).toBe(2)
    expect(assistants[0]!.media?.map((m) => m.path)).toEqual(['workspace/generated/sichuan_tea.png'])
    expect(assistants[1]!.media?.map((m) => m.path)).toEqual(['workspace/generated/sichuan_tea_v2.png'])

    const transcript = parseHistoryTranscript(rawHistory)
    expect(transcript).toHaveLength(2)
    expect(transcript[1]!.role).toBe('bot')
    expect(transcript[1]!.media?.map((m) => m.path)).toEqual([
      'workspace/generated/sichuan_tea.png',
      'workspace/generated/sichuan_tea_v2.png'
    ])
  })

  it('retains textless attachment-only user turns as turn boundaries in parseHistoryTranscript (#173)', () => {
    const rawHistory = {
      ok: true,
      result: {
        chat_events: [
          { event_name: 'message.user', message_id: 'u1', occurred_at_ms: 1000, payload: { display_text: '生成一只小狗在草坪上的图片' } },
          {
            event_name: 'message.assistant', message_id: 'b1', occurred_at_ms: 1500,
            payload: { display_text: '生成好了，Magic。', attachments: [{ type: 'image', path: 'workspace/generated/puppy.png', image_id: 'puppy_1' }] }
          },
          {
            event_name: 'message.user', message_id: 'u2', occurred_at_ms: 2000,
            payload: { display_text: '', items: [{ type: 'image', filename: 'puppy.png', mime_type: 'image/png' }] }
          },
          {
            event_name: 'message.assistant', message_id: 'b2', occurred_at_ms: 2500,
            payload: { display_text: '小狗在草坪上', attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=2&se=2', image_id: 'puppy_1' }] }
          }
        ]
      }
    }
    const transcript = parseHistoryTranscript(rawHistory)
    expect(transcript.map((m) => [m.id, m.role, m.text, m.media?.map((p) => p.path) ?? []])).toEqual([
      ['muse_user_u1', 'user', '生成一只小狗在草坪上的图片', []],
      ['muse_native_b1', 'bot', '生成好了，Magic。', ['workspace/generated/puppy.png']],
      ['muse_user_u2', 'user', '[puppy.png]', []],
      ['muse_native_b2', 'bot', '小狗在草坪上', ['https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=2&se=2']]
    ])
  })

  it('deduplicates repeated presentation images across bubbles in one turn while allowing later turns (#169)', () => {
    const rawHistory = {
      ok: true,
      result: {
        chat_events: [
          { event_name: 'message.user', message_id: 'u1', occurred_at_ms: 1000, payload: { display_text: '生成1张公园的照片' } },
          {
            event_name: 'delta.message_done',
            message_id: 'a1',
            occurred_at_ms: 1500,
            payload: {
              status: 'completed',
              display_text: 'Magic，生成好了。',
              attachments: [{ type: 'image', path: '/home/muse/workspace/generated/park.png', image_id: 'park-1' }]
            }
          },
          {
            event_name: 'message.assistant',
            message_id: 'a2',
            occurred_at_ms: 1800,
            payload: {
              display_text: '公园的照片',
              attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=xyz&se=1', image_id: 'park-1' }]
            }
          },
          { event_name: 'message.user', message_id: 'u2', occurred_at_ms: 2000, payload: { display_text: '再发一次这张图' } },
          {
            event_name: 'message.assistant',
            message_id: 'a3',
            occurred_at_ms: 2500,
            payload: {
              display_text: '好的',
              attachments: [{ type: 'image', path: 'workspace/generated/park.png', image_id: 'park-1' }]
            }
          }
        ]
      }
    }
    const transcript = parseHistoryTranscript(rawHistory).filter((m) => m.role === 'bot')
    expect(transcript.map((m) => m.media?.map((p) => p.path) ?? [])).toEqual([
      ['workspace/generated/park.png'],
      [],
      ['workspace/generated/park.png']
    ])
    const assistants = historyAssistants(rawHistory)
    expect(assistants.map((m) => [m.text, m.media?.map((p) => p.path) ?? []])).toEqual([
      ['Magic，生成好了。', ['workspace/generated/park.png']],
      ['公园的照片', []],
      ['好的', ['workspace/generated/park.png']]
    ])
  })

  it('historyAssistantsAfterTurn never leaks old history bubbles below new chat replies', () => {
    const rawHistory = {
      ok: true,
      result: {
        chat_events: [
          { event_name: 'message.user', message_id: 'old_u1', occurred_at_ms: 1_700_000_000_000, payload: { display_text: 'old q1' } },
          { event_name: 'message.assistant', message_id: 'old_a1', occurred_at_ms: 1_700_000_005_000, payload: { display_text: 'old reply 1' } },
          { event_name: 'message.user', message_id: 'old_u2', occurred_at_ms: 1_700_000_010_000, payload: { display_text: 'old q2' } },
          { event_name: 'message.assistant', message_id: 'old_a2', occurred_at_ms: 1_700_000_015_000, payload: { display_text: 'old reply 2' } },
          { event_name: 'message.user', message_id: 'new_u3', occurred_at_ms: 1_800_000_000_000, payload: { display_text: 'new question' } },
          { event_name: 'message.assistant', message_id: 'new_a3', occurred_at_ms: 1_800_000_002_000, payload: { display_text: 'new answer' } }
        ]
      }
    }

    // With ackUserMessageId present: ONLY new_a3 is returned
    const filteredByAck = historyAssistantsAfterTurn(rawHistory, {
      ackUserMessageId: 'new_u3',
      knownAssistantIds: new Set(['new_a3']),
      turnStartedAtMs: 1_800_000_000_000
    })
    expect(filteredByAck.map((r) => r.id)).toEqual(['new_a3'])

    // Without ackUserMessageId: timestamp cutoff still excludes old_a1 & old_a2
    const filteredByTime = historyAssistantsAfterTurn(rawHistory, {
      knownAssistantIds: new Set(),
      turnStartedAtMs: 1_800_000_000_000
    })
    expect(filteredByTime.map((r) => r.id)).toEqual(['new_a3'])
  })

  it('parses ISO/seconds timestamps and keeps undated history strictly older than Date.now()', () => {
    expect(parseMuseTimestampMs({ created_at: '2026-11-20T10:00:00Z' })).toBe(Date.parse('2026-11-20T10:00:00Z'))
    expect(parseMuseTimestampMs({ occurred_at_ms: 1_700_000_000 })).toBe(1_700_000_000_000)

    const now = Date.now()
    const transcript = parseHistoryTranscript([
      { event_name: 'message.user', message_id: 'u1', payload: { display_text: 'first' } },
      { event_name: 'message.assistant', message_id: 'a1', payload: { display_text: 'second' } }
    ])
    expect(transcript).toHaveLength(2)
    expect(transcript[0]!.createdAt).toBeLessThan(now)
    expect(transcript[1]!.createdAt).toBeGreaterThan(transcript[0]!.createdAt)
    expect(transcript[1]!.createdAt).toBeLessThan(now)
  })
})

describe('sidebarCompat', () => {
  it('quiets incompatible/retired API errors while preserving genuine network errors', () => {
    expect(isIncompatibleApiError('skills.list: HTTP 404 Not Found')).toBe(true)
    expect(isIncompatibleApiError('quota: fetchSubscriptionAction unavailable (HTTP 404)')).toBe(true)
    expect(isIncompatibleApiError('[unimplemented] method ListGrokBotFoo')).toBe(true)
    expect(cleanSidebarError('invite: HTTP 405')).toBeUndefined()
    expect(cleanSidebarError('ECONNRESET while connecting')).toBe('ECONNRESET while connecting')
  })
})

describe('parseRichWidgets session_card (#34)', () => {
  it('parses Muse browser_task and credential vault widgets from transcript payloads', () => {
    const browserWidgets = parseRichWidgets({
      transcript: {
        widgets: [
          {
            widget_id: 'w-browser-1',
            kind: 'browser_task',
            data: {
              title: 'Browser',
              status: 'working',
              task_id: 'task-123',
              preview: { sha256: 'abc999', url: 'https://signin.aws.amazon.com' }
            }
          }
        ]
      }
    })
    expect(browserWidgets).toHaveLength(1)
    expect(browserWidgets[0]).toMatchObject({
      kind: 'session_card',
      cardType: 'browser',
      title: 'Browser',
      status: '正在工作',
      taskId: 'task-123',
      previewSha256: 'abc999'
    })

    const vaultWidgets = parseRichWidgets({
      presentations: [
        {
          id: 'w-vault-163',
          kind: 'credential_vault',
          data: {
            domain: 'mail.163.com',
            url: 'https://muse.ai/vault/163'
          },
          state: { status: 'pending' }
        }
      ]
    })
    expect(vaultWidgets).toHaveLength(1)
    expect(vaultWidgets[0]).toMatchObject({
      kind: 'session_card',
      cardType: 'vault',
      title: '安全存储 · mail.163.com',
      status: '待填写',
      url: 'https://muse.ai/vault/163'
    })
  })
})
