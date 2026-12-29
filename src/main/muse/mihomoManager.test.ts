import { describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\tmp\\botark-test' },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (s: string) => Buffer.from(s, 'utf8')),
    decryptStringAsync: vi.fn(async (b: Buffer) => ({ result: b.toString('utf8') }))
  }
}))

import {
  allocateSlotForAccount,
  buildMihomoConfigYaml,
  DEFAULT_MIHOMO_EXCLUDE_FILTER,
  expectedGroupTargets,
  listPhysicalInterfaces,
  MAX_MIHOMO_SLOTS,
  parseSubscriptionProxiesYaml,
  redactProviderProxyForView,
  redactSensitiveError,
  slotCountForBindings,
  validateBasePort,
  validateProviderProxy,
  validateSubscriptionUrl
} from './mihomoManager'

describe('mihomoManager pure helpers', () => {
  it('filters out TUN/VPN/virtual adapters and prioritizes Wi-Fi', () => {
    expect(DEFAULT_MIHOMO_EXCLUDE_FILTER).toContain('剩余流量')
    const info = (address: string, internal = false) => ({
      address,
      netmask: '255.255.255.0',
      family: 'IPv4' as const,
      mac: '00:00:00:00:00:00',
      internal,
      cidr: `${address}/24`
    })

    const result = listPhysicalInterfaces({
      'Loopback Pseudo-Interface 1': [info('127.0.0.1', true)],
      'Karing TUN Network Adapter': [info('172.19.0.1')],
      Tailscale: [info('100.64.0.1')],
      'vEthernet (WSL)': [info('172.20.0.1')],
      Ethernet: [info('192.168.1.5')],
      'WLAN 2': [info('192.168.1.10')]
    })

    expect(result).toEqual(['WLAN 2', 'Ethernet'])
  })

  it('builds a loopback-only fail-closed YAML without subscription URL or provider cache', () => {
    const yamlText = buildMihomoConfigYaml({
      nodes: [
        { name: 'US-1', type: 'http', server: '127.0.0.1', port: 40001 },
        { name: 'SG-1', type: 'http', server: '127.0.0.1', port: 40002 }
      ],
      bindings: {
        accA: { slot: 1, nodeName: 'US-1' },
        accB: { slot: 2, nodeName: 'MISSING-NODE' }
      },
      basePort: 18101,
      controllerPort: 45123,
      secret: 'secret-token-123',
      slotCount: 4,
      interfaceName: 'WLAN 2'
    })
    const doc = parseYaml(yamlText) as Record<string, unknown>

    expect(doc['mixed-port']).toBe(0)
    expect(doc['allow-lan']).toBe(false)
    expect(doc['bind-address']).toBe('127.0.0.1')
    expect(doc['interface-name']).toBe('WLAN 2')
    expect(doc['external-controller']).toBe('127.0.0.1:45123')
    expect(doc['secret']).toBe('secret-token-123')
    expect(doc['proxy-providers']).toBeUndefined()
    expect((doc['profile'] as Record<string, unknown>)['store-selected']).toBe(false)

    // Only bound existing proxies are embedded.
    const proxies = doc['proxies'] as Array<Record<string, unknown>>
    expect(proxies.map((p) => p['name'])).toEqual(['US-1'])

    // Each selector strictly contains ONLY its bound node or REJECT.
    const groups = doc['proxy-groups'] as Array<Record<string, unknown>>
    expect(groups).toHaveLength(4)
    expect(groups[0]?.['proxies']).toEqual(['US-1'])
    expect(groups[1]?.['proxies']).toEqual(['REJECT'])
    expect(groups[2]?.['proxies']).toEqual(['REJECT'])
    expect(groups[3]?.['proxies']).toEqual(['REJECT'])

    const listeners = doc['listeners'] as Array<Record<string, unknown>>
    expect(listeners.map((l) => [l['listen'], l['port'], l['proxy']])).toEqual([
      ['127.0.0.1', 18101, 'MUSE-1'],
      ['127.0.0.1', 18102, 'MUSE-2'],
      ['127.0.0.1', 18103, 'MUSE-3'],
      ['127.0.0.1', 18104, 'MUSE-4']
    ])

    expect(doc['rules']).toEqual(['MATCH,REJECT'])
  })

  it('parses subscription YAML, filters pseudo nodes, and computes strict targets', () => {
    const raw = `
proxies:
  - { name: '剩余流量：100 GB', type: http, server: 1.1.1.1, port: 80 }
  - { name: '套餐到期：永久', type: http, server: 1.1.1.1, port: 80 }
  - { name: 'COMPATIBLE', type: http, server: 1.1.1.1, port: 80 }
  - { name: 'US-1', type: http, server: 127.0.0.1, port: 40001 }
  - { name: 'US-1', type: http, server: 127.0.0.1, port: 40002 }
`
    const nodes = parseSubscriptionProxiesYaml(raw)
    expect(nodes.map((n) => n.name)).toEqual(['US-1'])
    const expected = expectedGroupTargets(
      { a: { slot: 1, nodeName: 'US-1' }, b: { slot: 2, nodeName: 'GONE' } },
      nodes,
      2
    )
    expect(expected.get(1)).toBe('US-1')
    expect(expected.get(2)).toBe('REJECT')
  })

  it('allocates deterministic slots, reuses gaps, and enforces MAX_MIHOMO_SLOTS', () => {
    const bindings = {
      acc1: { slot: 1, nodeName: 'US-1' },
      acc3: { slot: 3, nodeName: 'SG-1' }
    }
    expect(allocateSlotForAccount(bindings, 'acc1')).toBe(1)
    expect(allocateSlotForAccount(bindings, 'acc2')).toBe(2)
    expect(slotCountForBindings(bindings)).toBe(4)
    expect(slotCountForBindings({ acc5: { slot: 6 } })).toBe(6)

    const full: Record<string, { slot: number }> = {}
    for (let i = 1; i <= MAX_MIHOMO_SLOTS; i += 1) full[`a${i}`] = { slot: i }
    expect(() => allocateSlotForAccount(full, 'overflow')).toThrow(/已满/)
  })

  it('validates subscription URL, base port, provider proxy, and redacts secrets', () => {
    expect(validateSubscriptionUrl('https://sub.example.com/api')).toBe('https://sub.example.com/api')
    expect(() => validateSubscriptionUrl('file:///etc/passwd')).toThrow()
    expect(() => validateSubscriptionUrl('not-a-url')).toThrow()
    expect(validateBasePort(18101)).toBe(18101)
    expect(() => validateBasePort(80)).toThrow()
    expect(() => validateBasePort(65500)).toThrow()
    expect(validateProviderProxy('DIRECT')).toBe('DIRECT')
    expect(validateProviderProxy('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
    expect(() => validateProviderProxy('file:///bad')).toThrow()

    const scrubbed = redactSensitiveError(
      'fetch failed: https://sub.example.com/api?token=supersecret123 secret=abc999',
      ['abc999']
    )
    expect(scrubbed).not.toContain('supersecret123')
    expect(scrubbed).not.toContain('abc999')

    expect(redactProviderProxyForView('DIRECT')).toBe('DIRECT')
    expect(redactProviderProxyForView('http://alice:hunter2@127.0.0.1:7890')).toBe('http://***@127.0.0.1:7890')
    expect(redactProviderProxyForView('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
  })

  it('rejects direct/pseudo proxy types, invalid dialer-proxy chains, and hides YAML parse secrets', () => {
    const raw = `
proxies:
  - { name: EVIL_DIRECT, type: direct }
  - { name: EVIL_GROUP, type: select, server: 127.0.0.1, port: 1080 }
  - { name: BAD_DIALER, type: http, server: 127.0.0.1, port: 40001, dialer-proxy: DIRECT }
  - { name: CYC_A, type: http, server: 127.0.0.1, port: 40001, dialer-proxy: CYC_B }
  - { name: CYC_B, type: http, server: 127.0.0.1, port: 40002, dialer-proxy: CYC_A }
  - { name: VALID_RELAY, type: http, server: 127.0.0.1, port: 40001 }
  - { name: VALID_LEAF, type: socks5, server: 127.0.0.1, port: 40002, dialer-proxy: VALID_RELAY }
`
    expect(parseSubscriptionProxiesYaml(raw).map((n) => n.name)).toEqual(['VALID_RELAY', 'VALID_LEAF'])

    const badYaml = 'proxies:\n - name: X\n   type: http\n   password: "SUPER_SECRET_PASSWORD" trailing\n'
    expect(() => parseSubscriptionProxiesYaml(badYaml)).toThrow(/已隐藏原文/)
    try {
      parseSubscriptionProxiesYaml(badYaml)
    } catch (err) {
      expect((err as Error).message).not.toContain('SUPER_SECRET_PASSWORD')
    }
  })
})
