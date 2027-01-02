import { describe, expect, it } from 'vitest'
import { PLATFORMS } from '../../adapters/platforms'
import {
  assertIsolatedAdapter,
  createIsolatedModel,
  isolatedAdapterReason,
  listIsolatedAdapterSupport,
  listIsolatedBotCatalog
} from './isolated-adapters'

const SUPPORTED = ['gemini', 'qwen', 'doubao'] as const
const EXCLUDED = PLATFORMS.map((platform) => platform.id).filter((id) => !(SUPPORTED as readonly string[]).includes(id))

describe('PeerSync isolated adapters', () => {
  it('opts in Gemini, Qwen and Doubao and rejects every other adapter with a reason', () => {
    const support = listIsolatedAdapterSupport()
    expect(support.map((item) => item.platformId).sort()).toEqual([...PLATFORMS.map((item) => item.id)].sort())
    for (const platformId of SUPPORTED) {
      expect(support.find((item) => item.platformId === platformId)).toMatchObject({ supported: true, reason: null })
      expect(isolatedAdapterReason(platformId)).toBeNull()
    }
    for (const platformId of EXCLUDED) {
      const reason = isolatedAdapterReason(platformId)
      expect(reason, platformId).toEqual(expect.any(String))
      expect(reason!.length).toBeGreaterThan(10)
      expect(() => assertIsolatedAdapter(platformId)).toThrow(reason!)
      expect(() => createIsolatedModel(platformId, 'acct-1')).toThrow(/tools|session|thread|agent|history|feed|conversation|CLI|poll/i)
    }
    expect(() => createIsolatedModel('not-a-platform', 'acct-1')).toThrow(/not registered/)
  })

  it('never falls back from an unsupported adapter onto a supported one', () => {
    expect(() => createIsolatedModel('hermes', 'acct-1')).toThrow(/Hermes/)
    expect(() => createIsolatedModel('gemini-web', 'acct-1')).toThrow(/Gemini Web/)
    expect(isolatedAdapterReason('gemini')).toBeNull()
    expect(isolatedAdapterReason('qwen')).toBeNull()
    expect(isolatedAdapterReason('doubao')).toBeNull()
  })

  it('lists Gemini, Qwen and Doubao accounts for attach and keeps unsupported adapters visible', async () => {
    const catalog = await listIsolatedBotCatalog({
      gemini: async () => ['gemini-a'],
      qwen: async () => ['qwen-a'],
      doubao: async () => ['doubao-a']
    })
    expect(catalog.supported).toEqual([
      {
        platformId: 'gemini',
        name: expect.any(String),
        accounts: [{ id: 'gemini-a', label: 'gemini-a' }]
      },
      {
        platformId: 'qwen',
        name: expect.any(String),
        accounts: [{ id: 'qwen-a', label: 'qwen-a' }]
      },
      {
        platformId: 'doubao',
        name: expect.any(String),
        accounts: [{ id: 'doubao-a', label: 'doubao-a' }]
      }
    ])
    expect(catalog.unsupported.map((item) => item.platformId).sort()).toEqual([...EXCLUDED].sort())
    expect(catalog.unsupported.every((item) => item.reason.length > 0)).toBe(true)
    expect(catalog.unsupported).toHaveLength(12)
  })
})
