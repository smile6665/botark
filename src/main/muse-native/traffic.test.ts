import { afterEach, describe, expect, it } from 'vitest'
import { httpKey, recordGatewayBytes, recordHttp, resetTraffic, responseBytes, snapshotTraffic, summarizeTraffic } from './traffic'

afterEach(() => resetTraffic())

describe('muse traffic meter', () => {
  it('folds ids and vm hosts into one row', () => {
    expect(httpKey('https://muse.ai/api/hatch/vm/0f3a9c2e7d1b4a58/wake?x=1')).toBe('muse.ai/api/hatch/vm/:id/wake')
    expect(httpKey('https://abcd1234efgh.metaaivm.com/v1/x')).toBe('vm.metaaivm.com/v1/x')
  })

  it('counts requests once and bytes per frame', () => {
    recordGatewayBytes('a', 'egress.approvals', 0, true)
    recordGatewayBytes('a', 'egress.approvals', 1000)
    recordGatewayBytes('a', 'egress.approvals', 500)
    recordHttp('b', 'https://muse.ai/settings', 2048)
    const snap = snapshotTraffic()
    expect(snap.gateway['gw:egress.approvals']).toEqual({ count: 1, bytes: 1500 })
    expect(snap.http['muse.ai/settings']).toEqual({ count: 1, bytes: 2048 })
    const line = summarizeTraffic()!
    expect(line).toContain('accounts=2')
    expect(line).toContain('gw:egress.approvals=0.0MB/1')
  })

  it('is silent when nothing happened', () => {
    expect(summarizeTraffic()).toBeNull()
  })

  it('reads content-length only when present', () => {
    expect(responseBytes({ headers: { get: () => '1234' } })).toBe(1234)
    expect(responseBytes({ headers: { get: () => null } })).toBe(0)
  })
})
