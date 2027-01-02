import { describe, expect, it } from 'vitest'
import {
  httpStatusClass,
  isPlatformConnectivityReason,
  PLATFORM_CONNECTIVITY_REASONS,
  redactProxyCredentials
} from './platformConnectivity'

describe('platformConnectivity shared helpers', () => {
  it('classifies HTTP status codes into coarse classes', () => {
    expect(httpStatusClass(200)).toBe('2xx')
    expect(httpStatusClass(204)).toBe('2xx')
    expect(httpStatusClass(302)).toBe('3xx')
    expect(httpStatusClass(401)).toBe('4xx')
    expect(httpStatusClass(404)).toBe('4xx')
    expect(httpStatusClass(503)).toBe('5xx')
    expect(httpStatusClass(0)).toBeUndefined()
    expect(httpStatusClass(199)).toBeUndefined()
    expect(httpStatusClass(600)).toBeUndefined()
    expect(httpStatusClass(200.5)).toBeUndefined()
  })

  it('validates the closed set of failure reasons', () => {
    for (const reason of PLATFORM_CONNECTIVITY_REASONS) {
      expect(isPlatformConnectivityReason(reason)).toBe(true)
    }
    expect(isPlatformConnectivityReason('proxy_unknown')).toBe(false)
    expect(isPlatformConnectivityReason('')).toBe(false)
    expect(isPlatformConnectivityReason(42)).toBe(false)
    expect(isPlatformConnectivityReason(undefined)).toBe(false)
  })

  it('redacts proxy credentials in URLs and bare userinfo without touching path @ or emails', () => {
    expect(redactProxyCredentials('connect ECONNREFUSED http://alice:s3cr3t@proxy.local:8080')).toBe(
      'connect ECONNREFUSED http://***@proxy.local:8080'
    )
    expect(redactProxyCredentials('socks5://bob:p%40ss@10.0.0.2:1080 failed')).toBe(
      'socks5://***@10.0.0.2:1080 failed'
    )
    expect(redactProxyCredentials('https://tokenonly@proxy.example:443')).toBe(
      'https://***@proxy.example:443'
    )
    expect(redactProxyCredentials('tunnel via alice:s3cr3t@proxy.local:8080 refused')).toBe(
      'tunnel via ***@proxy.local:8080 refused'
    )
    expect(redactProxyCredentials('GET https://api.example.com/v1/@me failed')).toBe(
      'GET https://api.example.com/v1/@me failed'
    )
    expect(redactProxyCredentials('contact ops@example.com')).toBe('contact ops@example.com')
  })

  it('bounds redacted diagnostic length', () => {
    const long = `x`.repeat(500)
    const out = redactProxyCredentials(long)
    expect(out.length).toBe(240)
    expect(out.endsWith('…')).toBe(true)
  })
})
