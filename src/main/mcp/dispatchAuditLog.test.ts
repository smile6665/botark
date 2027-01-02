import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DispatchAuditLog, redactDispatchSummary } from './dispatchAuditLog'

describe('redactDispatchSummary', () => {
  it('redacts bearer tokens, API keys, passwords, long token-like strings, and card numbers', () => {
    const fakeBearer = 'abcdef1234567890_TOKENSECRET'
    const fakeApiKey = ['sk', 'testfixture1234567890abcdef'].join('-')
    const fakeGithub = ['ghp', '1234567890abcdefghijklmnop'].join('_')
    const fakeSlack = ['xoxb', '123456789012', 'abcdefghijklmnop'].join('-')
    const fakeCard = '4111 1111 1111 1111'
    const raw =
      `Send Authorization: Bearer ${fakeBearer} with api_key=${fakeApiKey} ` +
      `password="hunter2-secret" token: ${fakeGithub} ` +
      `card ${fakeCard} and key ${fakeSlack}`
    const out = redactDispatchSummary(raw)
    expect(out).not.toContain(fakeBearer)
    expect(out).not.toContain(fakeApiKey)
    expect(out).not.toContain('hunter2-secret')
    expect(out).not.toContain(fakeGithub)
    expect(out).not.toContain(fakeCard)
    expect(out).not.toContain(fakeSlack)
    expect(out).toContain('[REDACTED]')
  })

  it('redacts JSON-quoted secret pairs and underscore/hyphen compound keys even for short values', () => {
    const raw =
      '{"password":"hunter2","api_key":"shortsecret","session_token":"sess-tok-abc","session_id":"sid-12345"} ' +
      'session_token=plain-sess-token session_id=sid-999 auth: my-auth-secret private_key=priv-key-value ' +
      'cookie="session=xyz123" auth-token=tok-xyz'
    const out = redactDispatchSummary(raw)
    for (const leaked of [
      'hunter2',
      'shortsecret',
      'sess-tok-abc',
      'sid-12345',
      'plain-sess-token',
      'sid-999',
      'my-auth-secret',
      'priv-key-value',
      'session=xyz123',
      'tok-xyz'
    ]) {
      expect(out, `leaked ${leaked}`).not.toContain(leaked)
    }
    expect(out).toContain('"password":"[REDACTED]"')
    expect(out).toContain('"api_key":"[REDACTED]"')
    expect(out).toContain('session_token=[REDACTED]')
  })

  it('redacts AWS SigV4, GCS, and CloudFront presigned URL signatures, credentials, and security tokens', () => {
    const awsHexSig = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
    // All-digit hex edge case: would slip past letter+digit standalone heuristics.
    const awsDigitSig = '1234567890123456789012345678901234567890123456789012345678901234'
    const awsAccessKey = 'AKIAIOSFODNN7EXAMPLE'
    const awsSessionToken = 'FwoGZXIvYXdzEBYaDH1234567890sessiontokenvalue'
    const gcsAccessId = 'botark-signer@my-project.iam.gserviceaccount.com'
    const gcsSignature = 'mE2%2Fabc%2Bdef%3D%3Dshort'
    const cfPolicy = 'eyJTdGF0ZW1lbnQiOlt7IlJlc291cmNlIjoiaHR0cHM6Ly9jZG4ifV19'
    const cfSignature = 'AbCdEf~0123456789_-xyz'
    const cfKeyPairId = 'K1234567890ABCDEF'

    const awsUrl =
      `https://bucket.s3.amazonaws.com/report.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256` +
      `&X-Amz-Credential=${awsAccessKey}%2F20261230%2Fus-east-1%2Fs3%2Faws4_request` +
      `&X-Amz-Date=20261230T000000Z&X-Amz-Expires=900` +
      `&X-Amz-Security-Token=${awsSessionToken}&X-Amz-Signature=${awsHexSig}`
    const awsDigitUrl = `https://bucket.s3.amazonaws.com/a.png?X-Amz-Signature=${awsDigitSig}`
    const gcsUrl = `https://storage.googleapis.com/bucket/obj?GoogleAccessId=${gcsAccessId}&Expires=1790000000&Signature=${gcsSignature}`
    const cfUrl = `https://cdn.example.com/a.mp4?Policy=${cfPolicy}&Signature=${cfSignature}&Key-Pair-Id=${cfKeyPairId}`

    for (const url of [awsUrl, awsDigitUrl, gcsUrl, cfUrl, `"${awsUrl}"`]) {
      const out = redactDispatchSummary(url, 1_000)
      for (const leaked of [
        awsHexSig,
        awsDigitSig,
        awsAccessKey,
        awsSessionToken,
        gcsAccessId,
        gcsSignature,
        cfPolicy,
        cfSignature,
        cfKeyPairId
      ]) {
        expect(out, `leaked ${leaked} in ${out}`).not.toContain(leaked)
      }
      expect(out).toContain('[REDACTED]')
    }
    // Non-secret URL structure is preserved, and a quoted URL keeps its closing quote.
    const quoted = redactDispatchSummary(`"${awsUrl}"`, 1_000)
    expect(quoted).toContain('X-Amz-Signature=[REDACTED]"')
    expect(quoted).toContain('X-Amz-Credential=[REDACTED]&')
    expect(quoted).toContain('X-Amz-Security-Token=[REDACTED]&')
    // GCS URL-encoded signature keeps the trailing non-secret Expires parameter.
    expect(redactDispatchSummary(gcsUrl, 1_000)).toContain('Signature=[REDACTED]')
    expect(redactDispatchSummary(gcsUrl, 1_000)).toContain('Expires=1790000000')
  })

  it('collapses whitespace/control chars and truncates long private bodies', () => {
    const long = `Line one\nLine two\u0000 ${'x'.repeat(600)}`
    const out = redactDispatchSummary(long, 120)
    expect(out.length).toBeLessThanOrEqual(121)
    expect(out).not.toContain('\n')
    expect(out).not.toContain('\u0000')
    expect(out.startsWith('Line one Line two')).toBe(true)
    expect(out.endsWith('…')).toBe(true)
  })

  it('redacts Cloudflare Access JWTs and cloudflared tunnel tokens even with short signature segments', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.ab12'
    const tunnelToken = Buffer.from(
      JSON.stringify({ a: 'acc1234567890', t: '11111111-2222-4333-8444-555555555555', s: 'secret-bytes' })
    ).toString('base64')
    const out = redactDispatchSummary(`Cf-Access-Jwt-Assertion: ${jwt} cloudflared --token ${tunnelToken}`)
    expect(out).not.toContain(jwt)
    expect(out).not.toContain('ab12')
    expect(out).not.toContain(tunnelToken)
    expect(out).toContain('[REDACTED]')
  })

  it('redacts compound Cloudflare keys, non-eyJ JWTs, and whitespace-padded headers while preserving public hostnames', () => {
    const prettyJwt = 'ewogImEiOiAieCJ9.c2hvcnQ.c2ln'
    const cases: Array<[string, string[]]> = [
      ['TUNNEL_TOKEN=abcdefghijklmnopqrstuvwx', ['abcdefghijklmnopqrstuvwx']],
      ['{"TUNNEL_TOKEN":"abcdefghijklmnop"}', ['abcdefghijklmnop']],
      [`Cf-Access-Jwt-Assertion:   ${prettyJwt}`, [prettyJwt, 'c2hvcnQ', 'c2ln']],
      [`cf-access-jwt-assertion = ${prettyJwt}`, [prettyJwt, 'c2hvcnQ', 'c2ln']],
      [`{"cf-access-jwt-assertion":"${prettyJwt}"}`, [prettyJwt, 'c2hvcnQ', 'c2ln']],
      ['CF-Access-Client-Id: client-123.access CF-Access-Client-Secret=secret-cf-value-99', ['client-123.access', 'secret-cf-value-99']]
    ]
    for (const [raw, secrets] of cases) {
      const out = redactDispatchSummary(raw)
      for (const secret of secrets) {
        expect(out, `leaked ${secret} from ${raw}`).not.toContain(secret)
      }
      expect(out).toContain('[REDACTED]')
    }
    expect(redactDispatchSummary('Visit https://split-chunk-host.trycloudflare.com or mcp.example.com')).toContain(
      'split-chunk-host.trycloudflare.com'
    )
  })

  it('redacts letters-only xAI tokens and 20-character AWS access key ids', () => {
    const xaiLettersOnly = 'xai-abcdefghijklmnop'
    const xaiMixed = 'xai_AbCdEf1234567890'
    const awsKeyId = 'AKIAIOSFODNN7EXAMPLE'
    const out = redactDispatchSummary(`call with ${xaiLettersOnly} or ${xaiMixed} using ${awsKeyId} in region us-east-1`)
    expect(out).not.toContain(xaiLettersOnly)
    expect(out).not.toContain(xaiMixed)
    expect(out).not.toContain(awsKeyId)
    expect(out).toBe('call with [REDACTED] or [REDACTED] using [REDACTED] in region us-east-1')
    // Short or lowercase lookalikes in ordinary prose are left alone.
    expect(redactDispatchSummary('AKIASHORT and akiaiosfodnn7example')).toBe('AKIASHORT and akiaiosfodnn7example')
  })
})

describe('DispatchAuditLog', () => {
  let dir: string
  let filePath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'botark-dispatch-audit-'))
    filePath = join(dir, 'audit.json')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('bounds entries as a ring buffer and persists atomically with 0600 permissions', async () => {
    let clock = 1_000
    const log = new DispatchAuditLog({ filePath, maxEntries: 3, now: () => ++clock })
    for (let i = 1; i <= 5; i++) {
      log.record({
        tokenId: `tok_${i}`,
        tokenLabel: `Token ${i}`,
        clientAddress: '127.0.0.1',
        tool: 'delegate_task',
        category: 'send',
        target: 'acc-1:agent-a',
        summary: `task ${i} Bearer super-secret-raw-token-123456`,
        decision: 'allow',
        outcome: 'ok'
      })
    }

    log.record({
      tokenId: 'tok_json',
      tokenLabel: 'JSON Caller',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      summary: '{"password":"json-secret-pw","session_id":"raw-sid-777"} session_token=raw-session-tok',
      decision: 'allow',
      outcome: 'ok'
    })

    const entries = log.list()
    expect(entries.map((e) => e.tokenId)).toEqual(['tok_json', 'tok_5', 'tok_4'])
    expect(entries.every((e) => !e.summary?.includes('super-secret-raw-token-123456'))).toBe(true)

    const info = await stat(filePath)
    if (process.platform !== 'win32') expect(info.mode & 0o777).toBe(0o600)
    const raw = await readFile(filePath, 'utf8')
    expect(raw).not.toContain('super-secret-raw-token-123456')
    expect(raw).not.toContain('json-secret-pw')
    expect(raw).not.toContain('raw-sid-777')
    expect(raw).not.toContain('raw-session-tok')

    const reloaded = new DispatchAuditLog({ filePath, maxEntries: 3 })
    expect(reloaded.list().map((e) => e.tokenId)).toEqual(['tok_json', 'tok_5', 'tok_4'])

    expect(log.list(2).map((e) => e.tokenId)).toEqual(['tok_json', 'tok_5'])
  })

  it('clears entries and recovers safely from malformed files', async () => {
    const log = new DispatchAuditLog({ filePath, maxEntries: 5 })
    log.record({
      tokenId: 'default',
      tokenLabel: 'Default',
      clientAddress: '127.0.0.1',
      tool: 'list_agents',
      category: 'read',
      decision: 'allow',
      outcome: 'ok'
    })
    expect(log.list()).toHaveLength(1)
    log.clear()
    expect(log.list()).toEqual([])
    expect(new DispatchAuditLog({ filePath }).list()).toEqual([])

    await writeFile(filePath, '{not valid json', 'utf8')
    expect(new DispatchAuditLog({ filePath }).list()).toEqual([])
  })

  it('strips control/bidi characters and redacts secrets in audit target before persisting', async () => {
    const log = new DispatchAuditLog({ filePath, maxEntries: 5 })
    const entry = log.record({
      tokenId: 'tok_1',
      tokenLabel: 'Caller',
      clientAddress: '127.0.0.1',
      tool: 'call_mini_app',
      category: 'tools',
      target: 'app\u0000\u202eBearer super-secret-target-token-123456',
      decision: 'denied',
      outcome: 'error',
      errorCategory: 'invalid_request'
    })
    expect(entry.target).not.toContain('\u0000')
    expect(entry.target).not.toContain('\u202e')
    expect(entry.target).not.toContain('super-secret-target-token-123456')
    const onDisk = await readFile(filePath, 'utf8')
    expect(onDisk).not.toContain('super-secret-target-token-123456')
    expect(onDisk).not.toContain('\\u202e')
  })

  it('persists targetMode (fresh vs continue) across 0600 disk reloads even when a UUID session id is redacted (#376)', async () => {
    const log = new DispatchAuditLog({ filePath, maxEntries: 10 })
    log.record({
      tokenId: 'tok_1',
      tokenLabel: 'Caller',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'bot:meta-muse:muse_1',
      targetMode: 'fresh',
      decision: 'allow',
      outcome: 'ok'
    })
    log.record({
      tokenId: 'tok_1',
      tokenLabel: 'Caller',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'session:meta-muse:muse_1:a1b2c3d4-e5f6-4789-abcd-ef1234567890',
      targetMode: 'continue',
      decision: 'approved',
      outcome: 'ok'
    })
    // Unknown targetMode values are dropped on record.
    log.record({
      tokenId: 'tok_1',
      tokenLabel: 'Caller',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'room:room_1',
      targetMode: 'bogus' as never,
      decision: 'allow',
      outcome: 'ok'
    })

    const info = await stat(filePath)
    if (process.platform !== 'win32') expect(info.mode & 0o777).toBe(0o600)
    const reloaded = new DispatchAuditLog({ filePath, maxEntries: 10 }).list()
    const [roomEntry, continueEntry, freshEntry] = reloaded
    expect(freshEntry).toMatchObject({ target: 'bot:meta-muse:muse_1', targetMode: 'fresh' })
    expect(continueEntry?.targetMode).toBe('continue')
    expect(continueEntry?.target?.startsWith('session:meta-muse:muse_1:')).toBe(true)
    expect(roomEntry?.targetMode).toBeUndefined()
  })

  it('redacts presigned URL signatures in delegated task summaries and errors before persisting to disk', async () => {    const log = new DispatchAuditLog({ filePath, maxEntries: 5 })
    const sig = 'deadbeef0123456789deadbeef0123456789deadbeef0123456789deadbeef'
    const gcsSig = 'zZ9%2Fpresigned%2Bsig%3D'
    const entry = log.record({
      tokenId: 'tok_presigned',
      tokenLabel: 'Caller',
      clientAddress: '127.0.0.1',
      tool: 'delegate_task',
      category: 'send',
      target: 'room:room_research',
      summary:
        `Fetch https://bucket.s3.amazonaws.com/f.pdf?X-Amz-Security-Token=sess-abc-123&X-Amz-Signature=${sig} ` +
        `then https://storage.googleapis.com/b/o?GoogleAccessId=svc@p.iam.gserviceaccount.com&Signature=${gcsSig}`,
      decision: 'approved',
      outcome: 'error',
      errorCategory: 'execution_failed'
    })
    expect(entry.summary).not.toContain(sig)
    expect(entry.summary).not.toContain(gcsSig)
    expect(entry.summary).not.toContain('sess-abc-123')
    expect(entry.summary).not.toContain('svc@p.iam.gserviceaccount.com')
    const onDisk = await readFile(filePath, 'utf8')
    for (const leaked of [sig, gcsSig, 'sess-abc-123', 'svc@p.iam.gserviceaccount.com']) {
      expect(onDisk, `leaked ${leaked}`).not.toContain(leaked)
    }
  })
})
