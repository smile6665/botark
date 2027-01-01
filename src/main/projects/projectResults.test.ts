import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROJECT_RESULT_TEXT_MAX, PROJECT_RESULTS_MAX } from '@shared/projects'
import { redactSecrets, summarizeTurnResult } from './projectResults'
import { ProjectStore } from './projectStore'

let base: string
let store: ProjectStore

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'project-results-')))
  await mkdir(join(base, 'home', 'site'), { recursive: true })
  await writeFile(join(base, 'home', 'site', 'plan.md'), 'plan')
  store = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
})
afterEach(() => rm(base, { recursive: true, force: true }))

function attached() {
  const project = store.create('Launch site')
  store.attach({ kind: 'room', id: 'room_a' }, project.id)
  store.attach({ kind: 'chat', botId: 'bot_1' }, project.id)
  store.attach({ kind: 'chat', botId: 'bot_2' }, project.id)
  return project
}

const results = () => store.snapshot().projects[0]!.results ?? []

describe('results collected into a project', () => {
  it('shows a room result to other attached sessions, with its source and bot, but not back to the room', async () => {
    attached()
    expect(store.collect({
      target: { kind: 'room', id: 'room_a' }, botId: 'bot_m', botName: 'Mira', sourceName: 'Launch room',
      text: '[FINAL]\nLanding page copy is drafted in site/landing.md.'
    })).toBe(true)
    expect(results()).toMatchObject([{ sourceKey: 'room:room_a', sourceName: 'Launch room', botId: 'bot_m', botName: 'Mira',
      text: 'Landing page copy is drafted in site/landing.md.' }])
    expect(results()[0]!.at).toEqual(expect.any(Number))

    const chat = await store.brief({ kind: 'chat', botId: 'bot_1' }, 'tools')
    expect(chat?.text).toContain('Recent results from other chats:')
    expect(chat?.text).toContain('- Launch room · Mira: Landing page copy is drafted in site/landing.md.')
    const room = await store.brief({ kind: 'room', id: 'room_a' }, 'tools')
    expect(room?.text).not.toContain('Recent results')
  })

  it('shows a 1:1 result to rooms and other chats on the same project', async () => {
    attached()
    expect(store.collect({ target: { kind: 'chat', botId: 'bot_1' }, botId: 'bot_1', botName: 'Hermes', sourceName: 'Hermes', text: 'Fixed the build.' }))
      .toBe(true)
    expect((await store.brief({ kind: 'room', id: 'room_a' }, 'tools'))?.text).toContain('- Hermes · Hermes: Fixed the build.')
    expect((await store.brief({ kind: 'chat', botId: 'bot_2' }, 'tools'))?.text).toContain('Fixed the build.')
    expect((await store.brief({ kind: 'chat', botId: 'bot_1' }, 'tools'))?.text).not.toContain('Fixed the build.')
  })

  it('never collects from PeerSync or Slack rooms, unattached chats, or disallowed bots', () => {
    const project = attached()
    store.setDefault(project.id)
    expect(store.collect({ target: { kind: 'peer', roomId: 'peer_1' }, botId: 'bot_m', sourceName: 'Peer', text: 'x' })).toBe(false)
    expect(store.collect({ target: { kind: 'room', id: 'room_a', external: true }, botId: 'bot_m', sourceName: 'Slack', text: 'x' })).toBe(false)
    expect(store.collect({ target: { kind: 'room', id: 'room_slack', external: true }, botId: 'bot_m', sourceName: 'Slack', text: 'x' })).toBe(false)
    store.attach({ kind: 'chat', botId: 'bot_off' }, '')
    expect(store.collect({ target: { kind: 'chat', botId: 'bot_off' }, botId: 'bot_off', sourceName: 'Off', text: 'x' })).toBe(false)
    store.setBots(project.id, ['bot_1'])
    expect(store.collect({ target: { kind: 'chat', botId: 'bot_2' }, botId: 'bot_2', sourceName: 'Two', text: 'x' })).toBe(false)
    expect(store.collect({ target: { kind: 'room', id: 'room_a' }, botId: 'bot_m', sourceName: 'Room', text: 'x' })).toBe(false)
    expect(store.collect({ target: { kind: 'chat', botId: 'bot_1' }, botId: 'bot_1', sourceName: 'One', text: '   ' })).toBe(false)
    expect(results()).toEqual([])
  })

  it('keeps one entry per session and bot, caps the list and the text, and survives a reload', () => {
    attached()
    store.collect({ target: { kind: 'room', id: 'room_a' }, botId: 'bot_m', sourceName: 'Room', text: 'first' })
    store.collect({ target: { kind: 'room', id: 'room_a' }, botId: 'bot_m', sourceName: 'Room', text: 'second' })
    expect(results().map((r) => r.text)).toEqual(['second'])
    for (let i = 0; i < PROJECT_RESULTS_MAX + 5; i++) {
      store.collect({ target: { kind: 'room', id: 'room_a' }, botId: `bot_${i}`, sourceName: 'Room', text: 'word '.repeat(400) })
    }
    expect(results()).toHaveLength(PROJECT_RESULTS_MAX)
    expect(results()[0]!.text.length).toBeLessThanOrEqual(PROJECT_RESULT_TEXT_MAX + 2)
    const reloaded = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
    expect(reloaded.snapshot().projects[0]!.results).toHaveLength(PROJECT_RESULTS_MAX)
  })

  it('lets the owner delete an entry', () => {
    const project = attached()
    store.collect({ target: { kind: 'chat', botId: 'bot_1' }, botId: 'bot_1', sourceName: 'One', text: 'one' })
    store.collect({ target: { kind: 'chat', botId: 'bot_2' }, botId: 'bot_2', sourceName: 'Two', text: 'two' })
    const [newest] = results()
    store.deleteResult(project.id, newest!.id)
    expect(results().map((r) => r.text)).toEqual(['one'])
    store.deleteResult(project.id, results()[0]!.id)
    expect(store.snapshot().projects[0]!.results).toBeUndefined()
  })

  it('adds no brief at all where no project applies', async () => {
    attached()
    expect(await store.brief({ kind: 'room', id: 'room_other' }, 'tools')).toBeNull()
    expect(await store.brief({ kind: 'chat', botId: 'bot_other' }, 'manual')).toBeNull()
  })

  it('keeps the brief short with many results', async () => {
    store.setDefault(attached().id)
    for (let i = 0; i < 10; i++) {
      expect(store.collect({ target: { kind: 'chat', botId: `bot_${i}` }, botId: `bot_${i}`, sourceName: `Chat ${i}`, text: 'x'.repeat(290) }))
        .toBe(true)
    }
    const text = (await store.brief({ kind: 'room', id: 'room_a' }, 'tools'))!.text
    expect(text.split('\n').filter((line) => line.startsWith('- Chat '))).toHaveLength(3)
    expect(text.length).toBeLessThan(1500)
  })
})

describe('result summaries', () => {
  it('drops echoed briefs, code blocks, and the FINAL marker, and clips long replies', () => {
    const raw = '<botark-project>\nProject: X\n</botark-project>\n[FINAL]\nDone.\n```ts\nconst x = 1\n```\nShipped.'
    expect(summarizeTurnResult(raw)).toBe('Done. Shipped.')
    const long = summarizeTurnResult('A sentence here. '.repeat(40))
    expect(long.length).toBeLessThanOrEqual(PROJECT_RESULT_TEXT_MAX + 2)
    expect(long.endsWith(' …')).toBe(true)
  })

  it('redacts whole quoted assignments including escaped quotes and truncated values', () => {
    expect(redactSecrets('password: "my secret phrase"; done')).toBe('password: [redacted]; done')
    expect(redactSecrets(String.raw`"token": "a \"quoted\" value", ok`)).toBe('"token": [redacted], ok')
    expect(redactSecrets(String.raw`secret='it\'s a secret' ok`)).toBe('secret=[redacted] ok')
    expect(redactSecrets('api_key="cut off here')).toBe('api_key=[redacted]')
  })

  it('redacts keys, tokens, credentials, and seed phrases', () => {
    const text = redactSecrets([
      'key sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'gh ghp_abcdefghijklmnopqrstuvwxyz0123',
      'aws AKIAABCDEFGHIJKLMNOP',
      'API_KEY=very-secret-value',
      'password: hunter22',
      'url https://user:pa55word@example.com/x',
      'wallet 0x' + 'ab'.repeat(32),
      'Bearer abcdefghijklmnopqrstuvwxyz',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\n-----END OPENSSH PRIVATE KEY-----'
    ].join('\n'))
    for (const secret of ['sk-ant-api03', 'ghp_', 'AKIAABCD', 'very-secret-value', 'hunter22', 'pa55word', 'abababab', 'b3BlbnNz', 'abcdefghijklmnopqrstuvwxyz']) {
      expect(text, secret).not.toContain(secret)
    }
    expect(text).toContain('API_KEY=[redacted]')
    expect(text).toContain('https://[redacted]@example.com')
    const seed = redactSecrets('Your seed phrase: abandon ability able about above absent absorb abstract absurd abuse access accident')
    expect(seed).not.toContain('abandon')
    // Ordinary prose stays readable.
    expect(redactSecrets('The author: Mira wrote the plan and the secretary: Kim reviewed it.'))
      .toBe('The author: Mira wrote the plan and the secretary: Kim reviewed it.')
  })
})
