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
  listPhysicalInterfaces,
  slotCountForBindings,
  validateBasePort,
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

  it('builds a loopback-only fail-closed Mihomo YAML config', () => {
    const yamlText = buildMihomoConfigYaml({
      subscriptionUrl: 'https://example.com/sub?token=abc',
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
    expect((doc['profile'] as Record<string, unknown>)['store-selected']).toBe(true)

    const airport = (doc['proxy-providers'] as Record<string, Record<string, unknown>>)['airport']!
    expect(airport['url']).toBe('https://example.com/sub?token=abc')
    expect(airport['proxy']).toBe('DIRECT')

    const groups = doc['proxy-groups'] as Array<Record<string, unknown>>
    expect(groups).toHaveLength(4)
    expect(groups[0]?.['name']).toBe('MUSE-1')
    expect(groups[3]?.['name']).toBe('MUSE-4')
    expect(groups[0]?.['type']).toBe('select')
    expect(groups[0]?.['exclude-filter']).toContain('剩余流量')

    const listeners = doc['listeners'] as Array<Record<string, unknown>>
    expect(listeners.map((l) => [l['listen'], l['port'], l['proxy']])).toEqual([
      ['127.0.0.1', 18101, 'MUSE-1'],
      ['127.0.0.1', 18102, 'MUSE-2'],
      ['127.0.0.1', 18103, 'MUSE-3'],
      ['127.0.0.1', 18104, 'MUSE-4']
    ])

    expect(doc['rules']).toEqual(['MATCH,REJECT'])
  })

  it('allocates stable deterministic slots and reuses freed gaps', () => {
    const bindings = {
      acc1: { slot: 1, nodeName: 'US-1' },
      acc3: { slot: 3, nodeName: 'SG-1' }
    }
    expect(allocateSlotForAccount(bindings, 'acc1')).toBe(1)
    expect(allocateSlotForAccount(bindings, 'acc2')).toBe(2)
    expect(slotCountForBindings(bindings)).toBe(4)
    expect(slotCountForBindings({ acc5: { slot: 6 } })).toBe(6)
  })

  it('validates subscription URL and base port strictly', () => {
    expect(validateSubscriptionUrl('https://sub.example.com/api')).toBe('https://sub.example.com/api')
    expect(() => validateSubscriptionUrl('file:///etc/passwd')).toThrow()
    expect(() => validateSubscriptionUrl('not-a-url')).toThrow()
    expect(validateBasePort(18101)).toBe(18101)
    expect(() => validateBasePort(80)).toThrow()
    expect(() => validateBasePort(65500)).toThrow()
  })
})
