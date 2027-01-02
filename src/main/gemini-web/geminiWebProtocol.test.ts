import { describe, expect, it, vi } from 'vitest'
import {
  buildBatchexecuteBody,
  buildDeleteConversationPayload,
  buildGeminiWebBatchexecuteUrl,
  buildGeminiWebFollowUpWidget,
  buildGeminiWebSapisidHeader,
  buildGeminiWebStreamGenerateUrl,
  buildGetConversationPayload,
  buildListConversationsPayload,
  buildPinConversationPayload,
  buildRenameConversationPayload,
  buildStreamGenerateBody,
  buildStreamGeneratePayload,
  extractGeminiWebBootstrap,
  extractGeminiWebFollowUps,
  extractGeminiWebInitData,
  GEMINI_WEB_ORIGIN,
  GEMINI_WEB_RPC_IDS,
  GeminiWebBatchexecuteParser,
  GeminiWebStreamAccumulator,
  geminiWebAppUrl,
  geminiWebAuthUserFromUrl,
  isAllowedGeminiWebMediaUrl,
  isAllowedGeminiWebUrl,
  isGeminiWebAppUrl,
  mergeGeminiWebCookies,
  parseGeminiWebConversation,
  parseGeminiWebConversations,
  parseJsLiteral,
} from './geminiWebProtocol'

function encodeBatchexecuteChunk(rows: unknown[]): string {
  const json = JSON.stringify(rows)
  return `${json.length}\n${json}\n`
}

function wrbFrame(rpcId: string, payload: unknown): string {
  return encodeBatchexecuteChunk([['wrb.fr', rpcId, JSON.stringify(payload), null, null, null, 'generic']])
}

describe('geminiWebProtocol URL & auth helpers', () => {
  it('allows Gemini Web and Google auth hosts while rejecting lookalikes and non-http schemes', () => {
    expect(isAllowedGeminiWebUrl('https://gemini.google.com/app')).toBe(true)
    expect(isAllowedGeminiWebUrl('https://accounts.google.com/v3/signin/identifier')).toBe(true)
    expect(isAllowedGeminiWebUrl('https://lh3.googleusercontent.com/image')).toBe(true)
    expect(isAllowedGeminiWebUrl('about:blank')).toBe(true)
    expect(isAllowedGeminiWebUrl('https://gemini.google.com.evil.example/app')).toBe(false)
    expect(isAllowedGeminiWebUrl('https://evilgoogle.com/')).toBe(false)
    expect(isAllowedGeminiWebUrl('javascript:alert(1)')).toBe(false)
  })

  it('identifies Gemini app URLs and extracts multi-account authuser indices', () => {
    expect(isGeminiWebAppUrl('https://gemini.google.com/app')).toBe(true)
    expect(isGeminiWebAppUrl('https://gemini.google.com/gem/coding-helper')).toBe(true)
    expect(isGeminiWebAppUrl('https://gemini.google.com/u/2/app')).toBe(true)
    expect(isGeminiWebAppUrl('https://accounts.google.com/ServiceLogin')).toBe(false)
    expect(geminiWebAuthUserFromUrl('https://gemini.google.com/app?authuser=3')).toBe('3')
    expect(geminiWebAuthUserFromUrl('https://gemini.google.com/u/2/app')).toBe('2')
    expect(geminiWebAuthUserFromUrl('https://evil.com/app?authuser=1')).toBeUndefined()
    expect(geminiWebAppUrl('c_abc', '2')).toBe('https://gemini.google.com/u/2/app/abc?authuser=2')
    expect(geminiWebAppUrl(undefined, undefined, 'gem-helper')).toBe('https://gemini.google.com/gem/gem-helper')
  })

  it('computes deterministic SAPISIDHASH headers bound to gemini.google.com', () => {
    const header = buildGeminiWebSapisidHeader(
      [
        { name: 'SAPISID', value: 'fixture-sapisid' },
        { name: '__Secure-1PAPISID', value: 'fixture-1p' },
        { name: '__Secure-3PAPISID', value: 'fixture-3p' }
      ],
      1700000000
    )
    expect(header).toBeTruthy()
    const parts = header!.split(' ')
    expect(parts).toHaveLength(6)
    expect(parts[0]).toBe('SAPISIDHASH')
    expect(parts[1]).toMatch(/^1700000000_[0-9a-f]{40}$/)
    expect(buildGeminiWebSapisidHeader([{ name: 'NID', value: 'x' }])).toBeNull()
  })

  it('prefers .google.com session cookies over stale host-only cookies while keeping host-only OSID', () => {
    const geminiOriginJar = [
      // Chromium returns same-path cookies oldest-first; the stale host-only cookie must not win.
      { name: 'SAPISID', value: 'stale-host-sapisid', domain: 'gemini.google.com', hostOnly: true },
      { name: 'SAPISID', value: 'fresh-domain-sapisid', domain: '.google.com', hostOnly: false },
      { name: '__Secure-1PSID', value: 'stale-host-psid', domain: 'gemini.google.com', hostOnly: true },
      { name: '__Secure-1PSID', value: 'fresh-domain-psid', domain: '.google.com', hostOnly: false },
      { name: 'OSID', value: 'domain-osid', domain: '.google.com', hostOnly: false },
      { name: 'OSID', value: 'gemini-host-osid', domain: 'gemini.google.com', hostOnly: true }
    ]
    const merged = mergeGeminiWebCookies([[], geminiOriginJar])
    expect(merged).toEqual(expect.arrayContaining([
      { name: 'SAPISID', value: 'fresh-domain-sapisid' },
      { name: '__Secure-1PSID', value: 'fresh-domain-psid' },
      { name: 'OSID', value: 'gemini-host-osid' }
    ]))
  })
})

describe('parseJsLiteral & bootstrap extraction', () => {
  it('parses single-quoted JS object literals, sparse arrays, escapes, and void 0 without eval', () => {
    const src = `{key: 'ds:1', hash: 'abc', data: [null, ['hello\\nworld', , '\\u4f60\\u597d'], true, void 0, {a: "x\\\"y"}], sideChannel: {}}`
    const { value, end } = parseJsLiteral(src)
    expect(end).toBe(src.length)
    expect(value).toEqual({
      key: 'ds:1',
      hash: 'abc',
      data: [null, ['hello\nworld', null, '你好'], true, null, { a: 'x"y' }],
      sideChannel: {}
    })
    expect(() => parseJsLiteral('{unterminated: [1, 2')).toThrow()
  })

  it('extracts WIZ_global_data session tokens, profile, plan, and AF_initDataCallback conversations', () => {
    const html = `<!doctype html><html><body>
      <script>window.WIZ_global_data = {"SNlM0e":"fixture-at-token:1700000000","FdrFJe":"-8675658056195183585","cfb2h":"boq_bard-chat-ui_20261201.01_p0","qNYULb":"-9123456789012345678","opf0pb":"user@example.com"};</script>
      <div>Google AI Pro</div>
      <script>AF_initDataCallback({key: 'ds:0', hash: '11', data:[null, [["c_0123456789abcdef", "Trip planning", [1700000100, 0]]], null], sideChannel: {}});</script>
      <script>AF_initDataCallback({key: 'ds:1', hash: '12', data:[["c_fedcba9876543210", "Code review", [1700000200, 0]]], sideChannel: {}});</script>
    </body></html>`
    const bootstrap = extractGeminiWebBootstrap(html, 'https://gemini.google.com/u/1/app?authuser=1')
    expect(bootstrap.signedIn).toBe(true)
    expect(bootstrap.atToken).toBe('fixture-at-token:1700000000')
    expect(bootstrap.buildLabel).toBe('boq_bard-chat-ui_20261201.01_p0')
    expect(bootstrap.sessionId).toBe('-8675658056195183585')
    expect(bootstrap.authUser).toBe('1')
    expect(bootstrap.profile).toMatchObject({
      email: 'user@example.com',
      displayName: 'user',
      planDisplayName: 'Google AI Pro'
    })
    expect(bootstrap.initData).toHaveLength(2)
    expect(bootstrap.conversations.map((c) => c.conversationId)).toEqual([
      'c_fedcba9876543210',
      'c_0123456789abcdef'
    ])
  })

  it('marks sign-in redirects and missing SNlM0e tokens as signed out', () => {
    const redirectHtml = '<html><body><a href="https://accounts.google.com/ServiceLogin?continue=...">Sign in</a></body></html>'
    expect(extractGeminiWebBootstrap(redirectHtml, 'https://accounts.google.com/ServiceLogin').signedIn).toBe(false)
    expect(extractGeminiWebBootstrap('<script>WIZ_global_data = {"FdrFJe":"123"};</script>').signedIn).toBe(false)
    expect(extractGeminiWebInitData('<script>AF_initDataCallback({broken: [});</script>')).toEqual([])
  })

  it('accepts signed-in Gemini HTML that embeds accounts.google.com/ServiceLogin links in the Google OneBar (#157)', () => {
    const html = `<!doctype html><html><head><title>Google Gemini</title></head><body>
      <script>window.WIZ_global_data = {"SNlM0e":"signed-in-at-token:1790000000","cfb2h":"boq_gemini-web-uiserver_20261218.05_p0","FdrFJe":"-8033435192406510916","eptZe":"/_/BardChatUi/","oPEP7c":"alice@example.com","TuX5cc":"zh-CN"};</script>
      <a class="gb_bb" aria-label="Google Account: alice@example.com" href="https://accounts.google.com/SignOutOptions">Account</a>
      <a class="gb_cd" href="https://accounts.google.com/ServiceLogin?passive=1209600&amp;osid=1&amp;continue=https://gemini.google.com/app&amp;authuser=2">Add another account</a>
      <div>Google AI Pro</div>
    </body></html>`
    const bootstrap = extractGeminiWebBootstrap(html, 'https://gemini.google.com/app')
    expect(bootstrap.signedIn).toBe(true)
    expect(bootstrap.atToken).toBe('signed-in-at-token:1790000000')
    expect(bootstrap.buildLabel).toBe('boq_gemini-web-uiserver_20261218.05_p0')
    expect(bootstrap.sessionId).toBe('-8033435192406510916')
    expect(bootstrap.language).toBe('zh-CN')
    expect(bootstrap.profile).toMatchObject({ email: 'alice@example.com', displayName: 'alice', planDisplayName: 'Google AI Pro' })
  })

  it('rejects Google sign-in pages that carry their own WIZ_global_data SNlM0e token', () => {
    const glifHtml = `<!doctype html><html><head><title>Sign in - Google Accounts</title></head><body>
      <script>window.WIZ_global_data = {"SNlM0e":"glif-csrf-token:1790000000","FdrFJe":"1234567890123456789","eptZe":"/_/GlifWebSignIn/"};</script>
      <input id="identifierId" name="identifier" type="email" />
      <script>var flowName = "GlifWebSignIn";</script>
    </body></html>`
    expect(extractGeminiWebBootstrap(glifHtml, 'https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn').signedIn).toBe(false)
    expect(extractGeminiWebBootstrap(glifHtml, '').signedIn).toBe(false)
  })

  it('extracts SNlM0e past 64 KiB when WIZ_global_data contains an unparseable JS expression', () => {
    const padding = `"PaddingField":"${'x'.repeat(140_000)}",`
    const wiz = `<script>window.WIZ_global_data = {${padding}"Unparseable":new Date(0),"SNlM0e":"late-at-token","cfb2h":"boq_gemini-web-uiserver_late","FdrFJe":"-999"};</script>`
    const bootstrap = extractGeminiWebBootstrap(`<html><body>${wiz}</body></html>`)
    expect(bootstrap.signedIn).toBe(true)
    expect(bootstrap.atToken).toBe('late-at-token')
    expect(bootstrap.buildLabel).toBe('boq_gemini-web-uiserver_late')
    expect(bootstrap.sessionId).toBe('-999')
  })

  it('parses Closure boolean shorthands, hex numbers, and numeric object keys in WIZ literals', () => {
    const { value } = parseJsLiteral('{"a":!0,"b":!1,"c":0x10,37:["thought"],"SNlM0e":"tok"}')
    expect(value).toEqual({ a: true, b: false, c: 16, 37: ['thought'], SNlM0e: 'tok' })
  })
})

describe('batchexecute request encoding', () => {
  it('builds BardChatUi batchexecute URLs and form-encoded f.req / at bodies', () => {
    const url = new URL(buildGeminiWebBatchexecuteUrl({
      rpcId: GEMINI_WEB_RPC_IDS.GET_CONVERSATION,
      bootstrap: { sessionId: '-42', buildLabel: 'bl-1', authUser: '2' },
      sourcePath: '/gem/helper',
      requestId: 123000
    }))
    expect(url.origin + url.pathname).toBe(`${GEMINI_WEB_ORIGIN}/u/2/_/BardChatUi/data/batchexecute`)
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      rpcids: 'hNvQHb',
      'source-path': '/u/2/gem/helper',
      'f.sid': '-42',
      bl: 'bl-1',
      hl: 'en',
      _reqid: '123000',
      rt: 'c',
      authuser: '2'
    })

    const streamUrl = new URL(buildGeminiWebStreamGenerateUrl({
      bootstrap: { sessionId: '-42', buildLabel: 'bl-1', authUser: '2' },
      requestId: 123000
    }))
    expect(streamUrl.origin + streamUrl.pathname).toBe(`${GEMINI_WEB_ORIGIN}/u/2/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`)

    const batchParams = new URLSearchParams(buildBatchexecuteBody(
      [{ rpcId: 'MaZiqc', payload: buildListConversationsPayload(30) }],
      'token+abc=='
    ))
    expect(batchParams.get('at')).toBe('token+abc==')
    const batchFreq = JSON.parse(batchParams.get('f.req')!)
    expect(batchFreq[0][0]).toEqual(['MaZiqc', '[30,null,[0,null,1]]', null, 'generic'])

    const body = buildStreamGenerateBody(buildStreamGeneratePayload({ text: 'Hello "Gemini"' }), 'token+abc==')
    const params = new URLSearchParams(body)
    expect(params.get('at')).toBe('token+abc==')
    const freq = JSON.parse(params.get('f.req')!)
    expect(freq[0]).toBeNull()
    const inner = JSON.parse(freq[1])
    expect(inner[0][0]).toBe('Hello "Gemini"')
    expect(inner[2].slice(0, 3)).toEqual(['', '', ''])
  })

  it('threads follow-up turns onto the last (conversationId, responseId, candidateId) cursor', () => {
    const inner = buildStreamGeneratePayload({
      text: 'Follow up',
      conversationId: 'c_abc',
      responseId: 'r_def',
      candidateId: 'rc_ghi',
      gemId: 'helper',
      modelNumber: 3
    })
    expect(inner).toHaveLength(99)
    expect(inner[49]).toBe(40)
    expect(inner[79]).toBe(3)
    expect(inner[80]).toBe(1)
    const carbonInner = buildStreamGeneratePayload({ text: 'Complex', modelNumber: 8 })
    expect(carbonInner[49]).toBe(40)
    expect(carbonInner[68]).toBe(2)
    expect(carbonInner[83]).toBe(1)
    expect(carbonInner[91]).toBe(1)
    expect(carbonInner[96]).toBe(1)
    expect(carbonInner[98]).toBe(1)
    const wsNeon = buildStreamGeneratePayload({ text: 'WS', modelNumber: 3, noHangSlot: 0 })
    expect(wsNeon[49]).toBe(0)
    // Paid web-default (modelNumber defaults to 1, capacityTail=2) sets inner[49]=40; free/invalid tiers do not.
    expect(buildStreamGeneratePayload({ text: 'Paid default', capacityTail: 2 })[49]).toBe(40)
    expect(buildStreamGeneratePayload({ text: 'Free default', capacityTail: 1 })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'WS free default', capacityTail: 'null,1' })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'WS free spaced', capacityTail: 'null, 1' })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'WS paid default', capacityTail: 'null,2' })[49]).toBe(40)
    expect(buildStreamGeneratePayload({ text: 'WS paid spaced', capacityTail: 'null, 2' })[49]).toBe(40)
    expect(buildStreamGeneratePayload({ text: 'Empty tail', capacityTail: '' })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'Null string tail', capacityTail: 'null' })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'Zero num tail', capacityTail: 0 })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'Zero str tail', capacityTail: '0' })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'NaN tail', capacityTail: Number.NaN })[49]).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'NaN str tail', capacityTail: 'NaN' })[49]).toBeNull()
    expect(inner[0]).toEqual(['Follow up', 0, null, null, null, null, 0])
    expect((inner[2] as unknown[]).slice(0, 3)).toEqual(['c_abc', 'r_def', 'rc_ghi'])
    expect(inner[19]).toBe('helper')
    expect(buildListConversationsPayload(500)).toEqual([100, null, [0, null, 1]])
    expect(buildListConversationsPayload(30, undefined, true)).toEqual([30, null, [1, null, 1]])
    expect(buildGetConversationPayload('c_1')).toEqual(['c_1', 50, null, 1, [1], [4], null, 1])
    expect(buildRenameConversationPayload('c_1', ' New title ')).toEqual([null, [['title']], ['c_1', 'New title']])
    expect(buildPinConversationPayload('c_1', true, ' Title ')).toEqual([null, [['pinned']], ['c_1', 'Title', true]])
    expect(buildPinConversationPayload('c_1', false)).toEqual([null, [['pinned']], ['c_1', null, false]])
    expect(buildDeleteConversationPayload('c_1')).toEqual(['c_1'])
  })
})

describe('GeminiWebBatchexecuteParser', () => {
  const streamPayload1 = [
    [[['c_conv1', 'r_resp1', 'rc_cand1', null, [1700000000, 0]], ['# Hello\n']]]
  ]
  const streamPayload2 = [
    [[['c_conv1', 'r_resp1', 'rc_cand1', null, [1700000001, 0]], ['# Hello\n\n```ts\nconst x = "]]>\\n";\n```']]]
  ]
  const wire = `)]}'\n\n${wrbFrame('hNvQHb', streamPayload1)}${wrbFrame('hNvQHb', streamPayload2)}${encodeBatchexecuteChunk([['di', 42], ['af.httprm', 1, 'ok']])}`

  it('decodes wrb.fr inner JSON payloads and skips housekeeping envelopes', () => {
    const parser = new GeminiWebBatchexecuteParser()
    const events = [...parser.push(wire), ...parser.finish()]
    expect(events).toEqual([
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload1 },
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload2 }
    ])
  })

  it('produces identical events across every single-character chunk split', () => {
    const expected = [
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload1 },
      { kind: 'rpc', rpcId: 'hNvQHb', payload: streamPayload2 }
    ]
    for (let split = 0; split <= wire.length; split++) {
      const parser = new GeminiWebBatchexecuteParser()
      const events = [...parser.push(wire.slice(0, split)), ...parser.push(wire.slice(split)), ...parser.finish()]
      expect(events).toEqual(expected)
    }
  })

  it('surfaces batchexecute error envelopes and rejects truncated or oversized frames', () => {
    const errParser = new GeminiWebBatchexecuteParser()
    const errEvents = errParser.push(`)]}'\n${encodeBatchexecuteChunk([['e', 16, 'Unauthenticated']])}`)
    expect(errEvents).toEqual([{ kind: 'error', code: 16, message: 'Gemini Web batchexecute error 16' }])

    const nullParser = new GeminiWebBatchexecuteParser()
    expect(nullParser.push(`)]}'\n${encodeBatchexecuteChunk([['wrb.fr', 'hNvQHb', null, null, null, 403]])}`)).toEqual([
      { kind: 'error', code: 403, rpcId: 'hNvQHb', message: expect.stringContaining('hNvQHb') }
    ])

    const keepaliveParser = new GeminiWebBatchexecuteParser()
    expect([...keepaliveParser.push(`)]}'\n${encodeBatchexecuteChunk([['wrb.fr', null, null]])}`), ...keepaliveParser.finish()]).toEqual([])

    const truncated = new GeminiWebBatchexecuteParser()
    truncated.push(")]}'\n120\n[[\"wrb.fr\"")
    expect(() => truncated.finish()).toThrow('Truncated')

    const oversized = new GeminiWebBatchexecuteParser(16)
    expect(() => oversized.push(")]}'\n9999\n[]\n")).toThrow('size limit')
  })
})

describe('GeminiWebStreamAccumulator', () => {
  it('rejects foreign sibling candidates and locks a new chat to its first session', () => {
    const acc = new GeminiWebStreamAccumulator()
    acc.push([['c_A', 'r_1']])
    acc.push([null, ['c_B', 'r_7'], null, null, [['rc_7', ['foreign']]]])
    expect(acc.snapshot(false)).toMatchObject({ conversationId: 'c_A', text: '' })
    acc.push([[['c_B', 'r_7', 'rc_7'], ['foreign']]])
    expect(acc.lastFrameRejectedForeign).toBe(true)
    acc.push([[['c_A', 'r_1', 'rc_1'], ['valid']]])
    expect(acc.snapshot(true)).toMatchObject({ conversationId: 'c_A', text: 'valid' })
  })

  it('reassembles cumulative snapshots and delta chunks while picking the primary draft', () => {
    const acc = new GeminiWebStreamAccumulator()
    acc.push([
      [[['c_1', 'r_1', 'rc_primary', null, [1700000000, 0]], ['Here is ']]],
      [[['c_1', 'r_1', 'rc_alt', null, [1700000000, 0]], ['Alternate draft']]]
    ])
    acc.push([
      [[['c_1', 'r_1', 'rc_primary', null, [1700000000, 0]], ['Here is **markdown**:\n\n```py\nprint(1)']]]
    ])
    // Shorter out-of-order snapshot must not truncate accumulated text.
    acc.push([[[['c_1', 'r_1', 'rc_primary']], ['Here is ']]])
    // Delta continuation (non-cumulative chunk).
    acc.push([[[['c_1', 'r_1', 'rc_primary'], ['\n```']]]])

    const snap = acc.snapshot(true)
    expect(snap).toMatchObject({
      conversationId: 'c_1',
      responseId: 'r_1',
      candidateId: 'rc_primary',
      text: 'Here is **markdown**:\n\n```py\nprint(1)\n```'
    })
  })

  it('extracts thought summaries, search tool badges, and generated image metadata', () => {
    const acc = new GeminiWebStreamAccumulator()
    const candidate: unknown[] = [[['c_2', 'r_2', 'rc_img']], ['Generated image below:']]
    candidate[37] = ['Comparing image styles']
    candidate[8] = [['weather in Shanghai', 'https://www.google.com/search?q=weather']]
    candidate[20] = [[[['https://lh3.googleusercontent.com/generated-image-1=png', 1024, 768, 'diagram.png']]]]
    acc.push([candidate])

    const snap = acc.snapshot(true)
    expect(snap?.thought).toBe('Comparing image styles')
    expect(snap?.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Thinking', status: 'completed', summary: 'Comparing image styles' }),
      expect.objectContaining({ name: 'Google Search', status: 'completed', summary: 'weather in Shanghai' })
    ]))
    expect(snap?.media).toEqual([
      expect.objectContaining({
        kind: 'image',
        path: 'https://lh3.googleusercontent.com/generated-image-1=png',
        name: 'diagram.png',
        mimeType: 'image/png'
      })
    ])
  })

  it('upgrades anonymous early StreamGenerate frames when the candidate ID arrives later', () => {
    const acc = new GeminiWebStreamAccumulator()
    acc.push([[[['c_late', 'r_late', null], ['Hello']]]])
    acc.push([[[['c_late', 'r_late', ''], ['Hello **world**']]]])
    acc.push([[[['c_late', 'r_late', 'rc_assigned'], ['Hello **world**!']]]])
    acc.push([[[['c_late', 'r_late', 'rc_alt'], ['Alternate draft']]]])

    expect(acc.snapshot(true)).toMatchObject({
      conversationId: 'c_late',
      responseId: 'r_late',
      candidateId: 'rc_assigned',
      text: 'Hello **world**!'
    })
  })

  it('accumulates anonymous delta frames into one candidate instead of orphaning later chunks', () => {
    const acc = new GeminiWebStreamAccumulator()
    acc.push([[[['c_anon', 'r_anon', null], ['Part 1 ']]]])
    acc.push([[[['c_anon', 'r_anon', null], ['Part 2']]]])

    expect(acc.snapshot(true)?.text).toBe('Part 1 Part 2')
  })

  it('keeps only the first anonymous candidate per frame when multiple drafts omit candidate IDs', () => {
    const acc = new GeminiWebStreamAccumulator()
    acc.push([
      [[['c_drafts', 'r_drafts', null], ['Draft A']]],
      [[['c_drafts', 'r_drafts', null], ['Draft B']]]
    ])
    expect(acc.snapshot(false)?.text).toBe('Draft A')

    acc.push([
      [[['c_drafts', 'r_drafts', 'rc_a'], ['Draft A final']]],
      [[['c_drafts', 'r_drafts', 'rc_b'], ['Draft B final']]]
    ])
    expect(acc.snapshot(true)).toMatchObject({
      conversationId: 'c_drafts',
      responseId: 'r_drafts',
      candidateId: 'rc_a',
      text: 'Draft A final'
    })
  })
})

describe('Gemini Web conversation list & history normalization', () => {
  it('normalizes MaZiqc conversation lists with pagination tokens and chronological sorting', () => {
    const raw = [
      [
        ['c_older123456789', 'Older chat', [1700000000, 0]],
        ['c_newer123456789', 'Newer chat', [1700000500, 0], [1700000400, 0], null, 'gem_chef']
      ],
      'next-page-token'
    ]
    const parsed = parseGeminiWebConversations(raw)
    expect(parsed.nextPageToken).toBe('next-page-token')
    expect(parsed.conversations).toEqual([
      {
        conversationId: 'c_newer123456789',
        title: 'Newer chat',
        updatedAtMs: 1700000500000,
        createdAtMs: 1700000400000,
        gemId: 'gem_chef'
      },
      {
        conversationId: 'c_older123456789',
        title: 'Older chat',
        updatedAtMs: 1700000000000,
        createdAtMs: undefined,
        gemId: undefined
      }
    ])
  })

  it('normalizes bare conversation IDs in MaZiqc lists to the c_-prefixed session ID format', () => {
    const parsed = parseGeminiWebConversations([
      [
        ['0123456789abcdef', 'Bare chat', [1700000500, 0]],
        ['c_prefixed1234567', 'Prefixed chat', [1700000400, 0]]
      ]
    ])
    expect(parsed.conversations.map((c) => c.conversationId)).toEqual([
      'c_0123456789abcdef',
      'c_prefixed1234567'
    ])
  })

  it('keeps pinned MaZiqc conversations and sorts them ahead of newer unpinned chats', () => {
    const parsed = parseGeminiWebConversations([
      null,
      null,
      [
        ['c_recent123456789', 'Recent chat', null, null, null, [1700000900, 0]],
        ['c_pinned123456789', 'Pinned chat', true, null, null, [1700000100, 0]],
        ['c_older1234567890', 'Older chat', false, null, null, [1700000200, 0]]
      ]
    ])
    expect(parsed.conversations.map((c) => [c.conversationId, c.pinned === true])).toEqual([
      ['c_pinned123456789', true],
      ['c_recent123456789', false],
      ['c_older1234567890', false]
    ])
  })

  it('separates MaZiqc envelope items from both short and long pagination tokens', () => {
    const shortParsed = parseGeminiWebConversations([
      [['c_one12345678901', 'One', [1700000500, 0]]],
      'tok'
    ])
    expect(shortParsed.nextPageToken).toBe('tok')
    expect(shortParsed.conversations.map((c) => c.conversationId)).toEqual(['c_one12345678901'])

    const longToken = 'ABC_DEF-1234567890123456'
    const longParsed = parseGeminiWebConversations([
      [['c_two12345678901', 'Two', [1700000500, 0]]],
      longToken
    ])
    expect(longParsed.nextPageToken).toBe(longToken)
    expect(longParsed.conversations).toHaveLength(1)
    expect(longParsed.conversations[0]!.conversationId).toBe('c_two12345678901')

    const liveEnvelope = parseGeminiWebConversations([
      null,
      'LIVE_CURSOR_ABC123',
      [
        ['c_three123456789', 'Three', [1700000600, 0]],
        ['0123456789abcdef', 'Bare', [1700000400, 0]]
      ]
    ])
    expect(liveEnvelope.nextPageToken).toBe('LIVE_CURSOR_ABC123')
    expect(liveEnvelope.conversations.map((c) => c.conversationId)).toEqual([
      'c_three123456789',
      'c_0123456789abcdef'
    ])
  })

  it('parses otAQ7b model options, builds selection headers, and extracts reported [42] model names', async () => {
    const {
      parseGeminiWebModels,
      buildGeminiWebModelHeaders,
      extractReportedGeminiWebModel,
      isGeminiWebModelDowngraded,
      GEMINI_WEB_BATCH_EXTENSION_HEADERS
    } = await import('./geminiWebProtocol')
    const raw = Array.from({ length: 18 }, () => null as unknown)
    raw[15] = [
      ['56fdd199312815e2', 'Flash', 'Everyday help'],
      ['e6fa609c3fa255c0', 'Pro', 'Complex reasoning'],
      ['bad-id', 'Ignored', 'Not hex16']
    ]
    const models = parseGeminiWebModels(raw)
    expect(models).toEqual([
      { id: '56fdd199312815e2', label: 'Flash', description: 'Everyday help', capacityTail: 1, modelNumber: 1 },
      { id: 'e6fa609c3fa255c0', label: 'Pro', description: 'Complex reasoning', capacityTail: 1, modelNumber: 1 }
    ])
    expect(buildGeminiWebModelHeaders()).toEqual(GEMINI_WEB_BATCH_EXTENSION_HEADERS)
    expect(buildGeminiWebModelHeaders(models[0])).toEqual({
      'x-goog-ext-525001261-jspb': '[1,null,null,null,"56fdd199312815e2",null,null,0,[4,5,6,8],null,null,1,null,null,1]',
      'x-goog-ext-73010989-jspb': '[0]',
      'x-goog-ext-73010990-jspb': '[0,0,0]'
    })
    // Pro account flags [8] + tuple[17] modelNumber=3 + sessionId append [1, UUID]
    const proTuple = Array.from({ length: 18 }, () => null as unknown)
    proTuple[0] = 'e6fa609c3fa255c0'
    proTuple[1] = 'Neon'
    proTuple[12] = 'Deep analysis'
    proTuple[17] = 3
    const proRaw = Array.from({ length: 18 }, () => null as unknown)
    proRaw[15] = [proTuple]
    proRaw[16] = [8]
    const proModels = parseGeminiWebModels(proRaw)
    expect(proModels).toEqual([
      { id: 'e6fa609c3fa255c0', label: 'Neon', description: 'Deep analysis', capacityTail: 2, modelNumber: 3 }
    ])
    expect(buildGeminiWebModelHeaders(proModels[0], { sessionId: 'SESSION-UUID' })).toEqual({
      'x-goog-ext-525001261-jspb': '[1,null,null,null,"e6fa609c3fa255c0",null,null,0,[4,5,6,8],null,null,2,null,null,3,1,"SESSION-UUID"]',
      'x-goog-ext-73010989-jspb': '[0]',
      'x-goog-ext-73010990-jspb': '[0,0,0]'
    })
    // Capacity field 13 (tier flag 21 -> null,1) must NOT quote "null,1" as a string
    const f13Raw = Array.from({ length: 18 }, () => null as unknown)
    f13Raw[15] = [proTuple]
    f13Raw[16] = [21]
    const f13Models = parseGeminiWebModels(f13Raw)
    expect(buildGeminiWebModelHeaders(f13Models[0])['x-goog-ext-525001261-jspb']).toBe(
      '[1,null,null,null,"e6fa609c3fa255c0",null,null,0,[4,5,6,8],null,null,null,1,null,null,3]'
    )
    expect(extractReportedGeminiWebModel([[[['x', '56fdd199312815e2', null, null, '3.6 Flash', true]]]])).toBe('3.6 Flash')
    expect(isGeminiWebModelDowngraded('3.6 Flash', '3.6 Flash High')).toBe(false)
    expect(isGeminiWebModelDowngraded('Pro', 'Flash')).toBe(true)
  })

  it('treats batchexecute completion trailer ["e", N, null, null, bytes] as normal EOF, not an RPC error', () => {
    const parser = new GeminiWebBatchexecuteParser()
    const payload = JSON.stringify([[[['c_e1', 'r_e1', 'rc_e1']], ['Normal reply']]])
    const frame1 = JSON.stringify([['wrb.fr', 'hNvQHb', payload]])
    const trailer = JSON.stringify([['e', 4, null, null, 643]])
    const events = [
      ...parser.push(`)]}'\n\n${frame1.length}\n${frame1}\n${trailer.length}\n${trailer}\n`),
      ...parser.finish()
    ]
    expect(events.some((e) => e.kind === 'error')).toBe(false)
    expect(events.filter((e) => e.kind === 'rpc')).toHaveLength(1)

    // Real RPC error envelope ["e", 16, "Unauthenticated"] must still surface as error
    const errParser = new GeminiWebBatchexecuteParser()
    const errFrame = JSON.stringify([['e', 16, 'Unauthenticated']])
    const errEvents = errParser.push(`)]}'\n\n${errFrame.length}\n${errFrame}\n`)
    expect(errEvents).toEqual([{ kind: 'error', code: 16, message: 'Gemini Web batchexecute error 16' }])
  })

  it('separates nested MaZiqc envelopes from long cursor tokens', () => {
    const longToken = 'ABC_DEF-1234567890123456'
    const nestedLegacy = parseGeminiWebConversations([
      [[['c_n1', 'N1', [1700000500, 0]], ['c_n2', 'N2', [1700000400, 0]]], longToken]
    ])
    expect(nestedLegacy.nextPageToken).toBe(longToken)
    expect(nestedLegacy.conversations.map((c) => c.conversationId)).toEqual(['c_n1', 'c_n2'])

    const nestedLive = parseGeminiWebConversations([
      [null, longToken, [['c_l1', 'L1', [1700000600, 0]], ['c_l2', 'L2', [1700000300, 0]]]]
    ])
    expect(nestedLive.nextPageToken).toBe(longToken)
    expect(nestedLive.conversations.map((c) => c.conversationId)).toEqual(['c_l1', 'c_l2'])
  })

  it('normalizes multi-turn AF_initDataCallback history with attachments, code blocks, drafts, and follow-up cursor', () => {
    const markdownReply = 'Use `it.each`:\n\n```ts\nexpect(sum(1, 2)).toBe(3)\n```'
    const initData = [
      {
        key: 'ds:1',
        data: [
          null,
          [
            [
              ['r_user1', ['Summarize this file', null, [['att1', 'notes.txt', 'text/plain']]], null, [1700000000, 0]],
              [
                ['rc_ans1', ['Here is the summary.'], null, [1700000002, 0]],
                ['rc_ans1_draft2', ['Alternate draft.'], null, [1700000002, 0]]
              ]
            ],
            [
              ['r_user2', ['Show a test'], null, [1700000010, 0]],
              [
                ['rc_ans2', [markdownReply], null, [1700000012, 0]]
              ]
            ]
          ]
        ]
      }
    ]
    const transcript = parseGeminiWebConversation(initData, 'c_history1')
    expect(transcript.conversationId).toBe('c_history1')
    expect(transcript.messages.map((m) => [m.id, m.role])).toEqual([
      ['r_user1', 'user'],
      ['rc_ans1', 'assistant'],
      ['r_user2', 'user'],
      ['rc_ans2', 'assistant']
    ])
    expect(transcript.messages[0]).toMatchObject({
      text: 'Summarize this file',
      media: [{ kind: 'file', name: 'notes.txt', mimeType: 'text/plain' }]
    })
    expect(transcript.messages[3]?.text).toBe(markdownReply)
    expect(transcript.lastTurn).toEqual({
      conversationId: 'c_history1',
      responseId: 'r_user2',
      candidateId: 'rc_ans2'
    })
  })

  it('keeps the trailing user turn cursor when the last prompt has no assistant reply yet', () => {
    const transcript = parseGeminiWebConversation(
      [[['r_pending', ['Unanswered prompt'], null, [1700000100, 0]]]],
      'c_pending'
    )
    expect(transcript.messages).toHaveLength(1)
    expect(transcript.messages[0]).toMatchObject({ id: 'r_pending', role: 'user', text: 'Unanswered prompt' })
    expect(transcript.lastTurn).toEqual({ conversationId: 'c_pending', responseId: 'r_pending', candidateId: '' })
  })

  it('normalizes newest-first ListConversationTurns (hNvQHb) history into chronological messages and cursor', () => {
    const raw = [
      [
        [['c_rpc1', 'r_2', null, null, [1700000200, 0]], [1700000200, 0], [['Second question']], [[['rc_2', ['Second answer'], null, [1700000201, 0]]]]],
        [['c_rpc1', 'r_1', null, null, [1700000100, 0]], [1700000100, 0], [['First question']], [[['rc_1', ['First answer'], null, [1700000101, 0]]]]]
      ]
    ]
    const transcript = parseGeminiWebConversation(raw, 'c_rpc1')
    expect(transcript.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'First question'],
      ['assistant', 'First answer'],
      ['user', 'Second question'],
      ['assistant', 'Second answer']
    ])
    expect(transcript.lastTurn).toEqual({ conversationId: 'c_rpc1', responseId: 'r_2', candidateId: 'rc_2' })
  })
})

describe('PR #146 review regressions (protocol)', () => {
  it('does not mutate prototypes or read inherited __proto__ fields from WIZ_global_data or AF_initDataCallback', () => {
    const { value } = parseJsLiteral('{"__proto__": {"SNlM0e": "injected-token", "polluted": true}, "safe": 1}')
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.hasOwn(value as object, '__proto__')).toBe(true)

    const injected = extractGeminiWebBootstrap(
      '<script>WIZ_global_data = {"__proto__": {"SNlM0e": "injected-token", "opf0pb": "evil@example.com"}};</script>'
    )
    expect(injected.signedIn).toBe(false)
    expect(injected.atToken).toBeUndefined()
    expect(injected.profile.email).toBeUndefined()

    const initData = extractGeminiWebInitData(
      "<script>AF_initDataCallback({key: 'ds:1', __proto__: {data: [['injected']]}, safe: 1});</script>"
    )
    expect(initData).toEqual([])
  })

  it('extracts account email from data-email and single/double-quoted aria-label attributes', () => {
    const wiz = '<script>WIZ_global_data = {"SNlM0e":"tok"};</script>'
    expect(extractGeminiWebBootstrap(`${wiz}<div data-email="alice@example.com"></div>`).profile).toMatchObject({
      email: 'alice@example.com', displayName: 'alice'
    })
    expect(extractGeminiWebBootstrap(`${wiz}<div data-email='bob@example.com'></div>`).profile).toMatchObject({
      email: 'bob@example.com', displayName: 'bob'
    })
    expect(extractGeminiWebBootstrap(`${wiz}<div aria-label="Google Account: carol@example.com"></div>`).profile).toMatchObject({
      email: 'carol@example.com', displayName: 'carol'
    })
  })

  it('accepts CRLF batchexecute frames split between \\r and \\n and caps incomplete header buffering', () => {
    const payload = [[[['c_crlf', 'r_1', 'rc_1']], ['ok']]]
    const rows = [['wrb.fr', 'hNvQHb', JSON.stringify(payload), null]]
    const json = JSON.stringify(rows)
    const wire = `)]}'\r\n${json.length}\r\n${json}\r\n`
    const expected = [{ kind: 'rpc', rpcId: 'hNvQHb', payload }]
    for (let split = 0; split <= wire.length; split++) {
      const parser = new GeminiWebBatchexecuteParser()
      const events = [...parser.push(wire.slice(0, split)), ...parser.push(wire.slice(split)), ...parser.finish()]
      expect(events).toEqual(expected)
    }

    const unbounded = new GeminiWebBatchexecuteParser()
    expect(() => unbounded.push(")]}'\n12" + ' '.repeat(80))).toThrow('Invalid Gemini Web batchexecute frame header')
  })

  it('includes the HTTP status code in null-payload wrb.fr errors', () => {
    const parser = new GeminiWebBatchexecuteParser()
    const events = parser.push(`)]}'\n${encodeBatchexecuteChunk([['wrb.fr', 'hNvQHb', null, null, null, 401]])}`)
    expect(events).toEqual([
      { kind: 'error', code: 401, rpcId: 'hNvQHb', message: 'Gemini Web RPC hNvQHb returned no payload (HTTP 401)' }
    ])
  })

  it('restricts Gemini Web media URLs to https on exact or subdomain Google media hosts without credentials', () => {
    for (const url of [
      'https://lh3.googleusercontent.com/abc=png',
      'https://googleusercontent.com/abc',
      'https://lh3.ggpht.com/abc',
      'https://www.gstatic.com/gemini/a.png',
      'https://storage.googleapis.com/bucket/generated.png'
    ]) {
      expect(isAllowedGeminiWebMediaUrl(url)).toBe(true)
    }
    for (const url of [
      'http://lh3.googleusercontent.com/abc',
      'https://googleusercontent.com.evil.com/abc',
      'https://evilgoogleusercontent.com/abc',
      'https://storage.googleapis.com.evil.org/a.png',
      'https://user:pass@lh3.googleusercontent.com/abc',
      'https://gemini.google.com/app',
      'https://example.com/image.png',
      'javascript:alert(1)',
      ''
    ]) {
      expect(isAllowedGeminiWebMediaUrl(url)).toBe(false)
    }
  })
})

describe('candidate timestamp plausibility', () => {
  it('ignores small stray numbers before the real [seconds, micros] timestamp', () => {
    const raw = [
      [
        [
          ['r_user_ts', ['hello'], null, [1700000000, 0]],
          [
            [['rc_ans_ts', ['answer'], 2, [1700000002, 0]]]
          ]
        ]
      ]
    ]
    const transcript = parseGeminiWebConversation(raw, 'c_ts1')
    const assistant = transcript.messages.find((m) => m.role === 'assistant')
    expect(assistant?.createdAt).toBe(1700000002000)
  })
})

describe('image-only user turns in Gemini Web history', () => {
  it('retains AF_initDataCallback user turns with image attachments and empty text', () => {
    const initData = [
      {
        key: 'ds:1',
        data: [
          null,
          [
            [
              ['r_img_only', ['', [['https://lh3.googleusercontent.com/uploaded-shot=png', 640, 480]]], null, [1700000010, 0]],
              [['rc_img_ans', ['A red square.'], null, [1700000012, 0]]]
            ],
            [
              ['r_followup', ['What color was it?'], null, [1700000020, 0]],
              [['rc_followup_ans', ['Red.'], null, [1700000022, 0]]]
            ]
          ]
        ]
      }
    ]
    const transcript = parseGeminiWebConversation(initData, 'c_img_history')
    expect(transcript.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', ''],
      ['assistant', 'A red square.'],
      ['user', 'What color was it?'],
      ['assistant', 'Red.']
    ])
    expect(transcript.messages[0]?.media).toEqual([
      expect.objectContaining({ kind: 'image', path: 'https://lh3.googleusercontent.com/uploaded-shot=png' })
    ])
    expect(transcript.title).toBe('What color was it?')
  })

  it('retains hNvQHb RPC user turns with file/image attachments and empty text while dropping truly empty user turns', () => {
    const rpcPayload = [
      [
        [
          ['c_img_rpc', 'r_rpc_1'],
          [1700000020, 0],
          [['What is this?']],
          [[['rc_rpc_1', ['A diagram.'], null, [1700000021, 0]]]]
        ],
        [
          ['c_img_rpc', 'r_img_0'],
          [1700000010, 0],
          [['', null, [['att_img', 'diagram.png', 'image/png']]]],
          [[['rc_img_0', ['Uploaded diagram.'], null, [1700000011, 0]]]]
        ],
        [
          ['c_img_rpc', 'r_empty'],
          [1700000000, 0],
          [['']],
          [[['rc_empty', ['stray'], null, [1700000001, 0]]]]
        ]
      ]
    ]
    const transcript = parseGeminiWebConversation(rpcPayload, 'c_img_rpc')
    expect(transcript.messages.map((m) => [m.id, m.role, m.text])).toEqual([
      ['rc_empty', 'assistant', 'stray'],
      ['r_img_0', 'user', ''],
      ['rc_img_0', 'assistant', 'Uploaded diagram.'],
      ['r_rpc_1', 'user', 'What is this?'],
      ['rc_rpc_1', 'assistant', 'A diagram.']
    ])
    expect(transcript.messages.find((m) => m.id === 'r_img_0')?.media).toEqual([
      expect.objectContaining({ kind: 'image', name: 'diagram.png', mimeType: 'image/png' })
    ])
  })
})

describe('GeminiWebBatchexecuteParser UTF-8 byte & UTF-16 char framing', () => {
  it('emits Chinese and emoji frames immediately for every split point in both UTF-8 byte and UTF-16 char length modes', () => {
    const payload = [[[['c_utf8', 'r_1', 'rc_1']], ['你好，世界！这是中文流式测试，包含 emoji 🚀 和多行内容。\n第二行：继续输出。']]]
    const rows = [['wrb.fr', 'hNvQHb', JSON.stringify(payload), null]]
    const json = JSON.stringify(rows)
    const expected = [{ kind: 'rpc', rpcId: 'hNvQHb', payload }]

    const utf8Bytes = new TextEncoder().encode(json).byteLength
    expect(utf8Bytes).toBeGreaterThan(json.length)

    for (const mode of ['utf8-bytes', 'utf16-chars'] as const) {
      const len = mode === 'utf8-bytes' ? utf8Bytes : json.length
      const wire = `)]}'\n\n${len}\n${json}\n`
      for (let split = 0; split <= wire.length; split++) {
        const parser = new GeminiWebBatchexecuteParser()
        const events = [
          ...parser.push(wire.slice(0, split)),
          ...parser.push(wire.slice(split)),
          ...parser.finish()
        ]
        expect(events).toEqual(expected)
        expect(parser.detectedLengthUnit).toBe(mode)
      }

      // Frame must emit immediately upon receiving the final JSON char (before trailing newline arrives).
      const parser = new GeminiWebBatchexecuteParser()
      const immediate = parser.push(`)]}'\n\n${len}\n${json}`)
      expect(immediate).toEqual(expected)
      expect(parser.detectedLengthUnit).toBe(mode)
      expect(parser.finish()).toEqual([])
    }
  })

  it('handles multi-frame mixed Chinese streams with UTF-8 byte lengths across CRLF and LF', () => {
    const p1 = [[[['c_multi', 'r_1', 'rc_1']], ['第一段中文回复']]]
    const p2 = [[[['c_multi', 'r_1', 'rc_1']], ['第一段中文回复，第二段追加内容 🎉']]]
    const frame = (p: unknown, eol: string) => {
      const json = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(p), null]])
      return `${new TextEncoder().encode(json).byteLength}${eol}${json}${eol}`
    }
    const wire = `)]}'\r\n${frame(p1, '\r\n')}${frame(p2, '\n')}`
    const parser = new GeminiWebBatchexecuteParser()
    const collected = []
    for (const ch of wire) {
      collected.push(...parser.push(ch))
    }
    collected.push(...parser.finish())
    expect(collected).toEqual([
      { kind: 'rpc', rpcId: 'hNvQHb', payload: p1 },
      { kind: 'rpc', rpcId: 'hNvQHb', payload: p2 }
    ])
    expect(parser.detectedLengthUnit).toBe('utf8-bytes')
  })

  it('does not prematurely parse or fail on a partial UTF-16 char-counted Chinese frame', () => {
    const text = '测试中文'.repeat(20)
    const payload = [[[['c_partial', 'r_1', 'rc_1']], [text]]]
    const json = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(payload), null]])
    const header = `)]}'\n${json.length}\n`
    const partial = header + json.slice(0, Math.floor(json.length * 0.6))
    const parser = new GeminiWebBatchexecuteParser()
    expect(parser.push(partial)).toEqual([])
    const rest = parser.push(json.slice(Math.floor(json.length * 0.6)) + '\n')
    expect(rest).toEqual([{ kind: 'rpc', rpcId: 'hNvQHb', payload }])
    expect(parser.finish()).toEqual([])
  })

  it('parses a ~1 MiB UTF-16 char-counted Chinese frame fed in 4 KiB chunks in linear time', () => {
    const bigText = '中文性能测试'.repeat(60_000)
    const payload = [[[['c_big', 'r_1', 'rc_1']], [bigText]]]
    const json = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(payload), null]])
    const wire = `)]}'\n${json.length}\n${json}\n`
    const parser = new GeminiWebBatchexecuteParser()
    const t0 = performance.now()
    const events = []
    for (let i = 0; i < wire.length; i += 4096) {
      events.push(...parser.push(wire.slice(i, i + 4096)))
    }
    events.push(...parser.finish())
    const elapsedMs = performance.now() - t0
    expect(events).toEqual([{ kind: 'rpc', rpcId: 'hNvQHb', payload }])
    expect(parser.detectedLengthUnit).toBe('utf16-chars')
    expect(elapsedMs).toBeLessThan(150)
  })

  it('decodes LF-inclusive frames immediately when delivered one frame per chunk', () => {
    const p1 = [[[['c_lf1', 'r_lf1', 'rc_lf1']], ['Instant first frame']]]
    const p2 = [[[['c_lf1', 'r_lf1', 'rc_lf1']], ['Instant first frame, second']]]
    const j1 = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(p1), null]])
    const j2 = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(p2), null]])
    const f1 = `${j1.length + 2}\n${j1}\n`
    const f2 = `${j2.length + 2}\n${j2}\n`

    const parser = new GeminiWebBatchexecuteParser()
    const e1 = parser.push(`)]}'\n\n${f1}`)
    expect(e1).toEqual([{ kind: 'rpc', rpcId: 'hNvQHb', payload: p1 }])
    expect(parser.detectedLengthUnit).toBe('utf16-lf-inclusive')
    expect(parser.pendingTailLength).toBe(0)

    const e2 = parser.push(f2)
    expect(e2).toEqual([{ kind: 'rpc', rpcId: 'hNvQHb', payload: p2 }])
    expect(parser.pendingTailLength).toBe(0)
    expect(parser.finish()).toEqual([])

    // Also classifies back-to-back LF-inclusive frames as utf16-lf-inclusive (not line-fallback).
    const parserCombined = new GeminiWebBatchexecuteParser()
    const combined = parserCombined.push(`)]}'\n\n${f1}${f2}`)
    expect(combined).toEqual([
      { kind: 'rpc', rpcId: 'hNvQHb', payload: p1 },
      { kind: 'rpc', rpcId: 'hNvQHb', payload: p2 }
    ])
    expect(parserCombined.detectedLengthUnit).toBe('utf16-lf-inclusive')
    expect(parserCombined.finish()).toEqual([])
  })

  it('decodes 180-char complete LF-inclusive frames immediately and holds incomplete 180-char frames', () => {
    const baseText = 'a'.repeat(40)
    const makeExact180 = (targetJsonLen: number, kind: 'meta' | 'text') => {
      const make = (pad: string) => {
        const inner = kind === 'meta'
          ? [[[['c_180meta000000', `r_${pad}`, null]]]]
          : [[[['c_180text000000', 'r_180', 'rc_180']], [baseText + pad]]]
        return JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(inner), null]])
      }
      const base = make('')
      const diff = targetJsonLen - base.length
      expect(diff).toBeGreaterThanOrEqual(0)
      const json = make('x'.repeat(diff))
      expect(json.length).toBe(targetJsonLen)
      return { json, wire: `)]}'\n\n180\n${json}\n` }
    }

    const meta = makeExact180(178, 'meta')
    const metaParser = new GeminiWebBatchexecuteParser()
    const metaEvents = metaParser.push(meta.wire)
    expect(metaEvents).toHaveLength(1)
    expect(metaParser.detectedLengthUnit).toBe('utf16-lf-inclusive')
    expect(metaParser.pendingTailLength).toBe(0)

    const text = makeExact180(178, 'text')
    const textParser = new GeminiWebBatchexecuteParser()
    const textEvents = textParser.push(text.wire)
    expect(textEvents).toHaveLength(1)
    expect(textParser.detectedLengthUnit).toBe('utf16-lf-inclusive')
    expect(textParser.pendingTailLength).toBe(0)

    // Missing trailing LF on a 178-char body declared as 180 must NOT prematurely consume.
    const partialParser = new GeminiWebBatchexecuteParser()
    expect(partialParser.push(`)]}'\n\n180\n${text.json}`)).toEqual([])
    expect(partialParser.getDiagnostics()).toMatchObject({
      declaredLen: 180,
      availableUnits: 178,
      trailingLF: false,
      pendingTailLen: 182
    })
    expect(partialParser.push('\n')).toHaveLength(1)
    expect(partialParser.finish()).toEqual([])
  })

  it('handles CRLF LF-inclusive frames, control-only frames, line-fallback labeling, and rpc errors', () => {
    const payload = [[[['c_crlf', 'r_1', 'rc_1']], ['CRLF ok']]]
    const json = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(payload), null]])
    const crlfParser = new GeminiWebBatchexecuteParser()
    expect(crlfParser.push(`)]}'\r\n\r\n${json.length + 4}\r\n${json}\r\n`)).toEqual([
      { kind: 'rpc', rpcId: 'hNvQHb', payload }
    ])
    expect(crlfParser.detectedLengthUnit).toBe('utf16-lf-inclusive')

    // Control-only frames emit zero RPC events and record envelopeKind.
    const ctrlJson = JSON.stringify([['di', 42], ['af.httprm', 1, 'ok']])
    const ctrlParser = new GeminiWebBatchexecuteParser()
    expect(ctrlParser.push(`)]}'\n\n${ctrlJson.length + 2}\n${ctrlJson}\n`)).toEqual([])
    expect(ctrlParser.hasFrames).toBe(true)
    expect(ctrlParser.getDiagnostics().envelopeKind).toBe('mixed')

    // Non-envelope JSON falling through line recovery is labeled line-fallback, not utf8-bytes.
    const lineFallbackParser = new GeminiWebBatchexecuteParser()
    expect(lineFallbackParser.push(`)]}'\n\n9\n[1,2]\n99\n`)).toEqual([])
    expect(lineFallbackParser.detectedLengthUnit).toBe('line-fallback')

    // Array-style batchexecute error envelope still emits error under LF-inclusive framing.
    const errJson = JSON.stringify([['e', 16, 'Unauthenticated']])
    const errParser = new GeminiWebBatchexecuteParser()
    expect(errParser.push(`)]}'\n\n${errJson.length + 2}\n${errJson}\n`)).toEqual([
      { kind: 'error', code: 16, message: 'Gemini Web batchexecute error 16' }
    ])
  })

  it('prefers structured rpcTurns even when stray preview nodes also appear in the payload', () => {
    const rpcTurns = [
      [['c_mix', 'r_3', 'rc_3'], [1700000006, 0], [['Q3']], [[['rc_3', ['A3']]]]],
      [['c_mix', 'r_2', 'rc_2'], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]],
      [['c_mix', 'r_1', 'rc_1'], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]
    const strayPreview = ['rc_3', ['A3 preview'], null, [1700000006, 0]]
    const transcript = parseGeminiWebConversation([strayPreview, rpcTurns], 'c_mix')
    expect(transcript.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Q1'], ['assistant', 'A1'],
      ['user', 'Q2'], ['assistant', 'A2'],
      ['user', 'Q3'], ['assistant', 'A3']
    ])
    expect(transcript.lastTurn).toEqual({ conversationId: 'c_mix', responseId: 'r_3', candidateId: 'rc_3' })
  })

  it('filters out foreign conversation tuples and stray foreign candidates without recursing', () => {
    const foreignTurn = [['c_other', 'r_9', 'rc_9'], [1700000099, 0], [['Foreign Q']], [[['rc_9', ['Foreign A']]]]]
    const ownTurns = [
      [['c_target', 'r_2', 'rc_2'], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]],
      [['c_target', 'r_1', 'rc_1'], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]
    const mixed = parseGeminiWebConversation([foreignTurn, ...ownTurns], 'c_target')
    expect(mixed.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Q1'], ['assistant', 'A1'],
      ['user', 'Q2'], ['assistant', 'A2']
    ])
    expect(mixed.lastTurn?.conversationId).toBe('c_target')
    expect(mixed.lastTurn?.responseId).toBe('r_2')

    const pureForeign = parseGeminiWebConversation([foreignTurn], 'c_target')
    expect(pureForeign.messages).toEqual([])
    expect(pureForeign.lastTurn).toBeUndefined()
  })

  it('surfaces non-empty wrb.fr array error slots, deduplicates multi-frame turns, and computes pending bytes lazily', () => {
    const errSlotParser = new GeminiWebBatchexecuteParser()
    const errSlotJson = JSON.stringify([['wrb.fr', 'hNvQHb', null, null, null, [8]]])
    const errEvents = errSlotParser.push(`)]}'\n\n${errSlotJson.length + 2}\n${errSlotJson}\n`)
    expect(errEvents).toEqual([
      { kind: 'error', code: -1, rpcId: 'hNvQHb', message: expect.stringContaining('error slot') }
    ])

    const frame1 = [[['c_mf', 'r_2', 'rc_2'], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]]]
    const frame2 = [
      [['c_mf', 'r_2', 'rc_2'], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]],
      [['c_mf', 'r_1', 'rc_1'], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]
    const merged = parseGeminiWebConversation([{ data: frame1 }, { data: frame2 }], 'c_mf')
    expect(merged.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Q1'], ['assistant', 'A1'],
      ['user', 'Q2'], ['assistant', 'A2']
    ])

    const partialParser = new GeminiWebBatchexecuteParser()
    partialParser.push(`)]}'\n\n180\n中文测试`)
    expect(partialParser.getDiagnostics().availableBytes).toBeUndefined()
    expect(partialParser.getDiagnostics(true).availableBytes).toBe(12)
  })

  it('preserves all turns when r_ is missing, blank, or placeholder and never substitutes c_ as responseId', () => {
    const missingRidTurns = [
      [['c_A', ''], [1700000006, 0], [['Q3']], [[['rc_3', ['A3']]]]],
      [['c_A', ''], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]],
      [['c_A', ''], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]
    const parsed = parseGeminiWebConversation(missingRidTurns, 'c_A')
    expect(parsed.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Q1'], ['assistant', 'A1'],
      ['user', 'Q2'], ['assistant', 'A2'],
      ['user', 'Q3'], ['assistant', 'A3']
    ])
    expect(new Set(parsed.messages.map((m) => m.id)).size).toBe(6)
    expect(parsed.lastTurn).toEqual({ conversationId: 'c_A', responseId: '', candidateId: 'rc_3' })

    const blankAndPlaceholderTurns = [
      [['c_A', ''], [1700000008, 0], [['QP']], [[['rc_pending', ['AP']]]]],
      [['c_A', '   '], [1700000006, 0], [['QB']], [[['rc_', ['AB']]]]],
      [['c_A', 'r_'], [1700000004, 0], [['QE']], [[['rc_pending', ['AE']]]]]
    ]
    const parsedBad = parseGeminiWebConversation(blankAndPlaceholderTurns, 'c_A')
    expect(parsedBad.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'QE'], ['assistant', 'AE'],
      ['user', 'QB'], ['assistant', 'AB'],
      ['user', 'QP'], ['assistant', 'AP']
    ])
    expect(new Set(parsedBad.messages.map((m) => m.id)).size).toBe(6)
    expect(parsedBad.lastTurn).toEqual({ conversationId: 'c_A', responseId: '', candidateId: '' })

    // Reordering input frames must produce the same stable fallback message IDs.
    const reordered = parseGeminiWebConversation([...blankAndPlaceholderTurns].reverse(), 'c_A')
    expect(reordered.messages.map((m) => m.id)).toEqual(parsedBad.messages.map((m) => m.id))

    // Payload builder strictly isolates c_, r_, rc_ and drops orphan rc_ without a valid r_.
    expect(buildStreamGeneratePayload({
      text: 'Next',
      conversationId: 'c_A',
      responseId: 'c_A',
      candidateId: 'rc_3'
    })[2]).toEqual(['c_A', '', '', null, null, null, null, null, null, ''])
    expect(buildStreamGeneratePayload({
      text: 'Next',
      conversationId: 'c_A',
      responseId: 'r_',
      candidateId: 'rc_3'
    })[2]).toEqual(['c_A', '', '', null, null, null, null, null, null, ''])
    expect(buildStreamGeneratePayload({
      text: 'Next',
      conversationId: 'c_A',
      responseId: 'r_3',
      candidateId: 'rc_pending'
    })[2]).toEqual(['c_A', 'r_3', '', null, null, null, null, null, null, ''])
  })
})

describe('Gemini Web FollowUp tag extraction (#342)', () => {
  it('strips trailing <FollowUp .../> tags into draft-insert widgets in AF_initDataCallback and hNvQHb history', () => {
    const rawReply = 'OK\n<FollowUp label="需要继续吗？" query="请继续。"/>'

    const initData = [
      {
        key: 'ds:1',
        data: [
          null,
          [
            [
              ['r_fu_1', ['只回复 OK'], null, [1700000100, 0]],
              [['rc_fu_1', [rawReply], null, [1700000102, 0]]]
            ]
          ]
        ]
      }
    ]
    const fromInit = parseGeminiWebConversation(initData, 'c_fu_init')
    const initAssistant = fromInit.messages.find((m) => m.role === 'assistant')
    expect(initAssistant?.text).toBe('OK')
    expect(initAssistant?.text).not.toContain('<FollowUp')
    expect(initAssistant?.richWidgets).toEqual([
      {
        kind: 'gemini_web_follow_ups',
        widgetId: 'geminiweb_followup_rc_fu_1',
        items: [{ label: '需要继续吗？', query: '请继续。' }]
      }
    ])

    const rpcPayload = [
      [
        [
          ['c_fu_rpc', 'r_rpc_fu'],
          [1700000200, 0],
          [['只回复 OK']],
          [[['rc_rpc_fu', [rawReply], null, [1700000202, 0]]]]
        ]
      ]
    ]
    const fromRpc = parseGeminiWebConversation(rpcPayload, 'c_fu_rpc')
    const rpcAssistant = fromRpc.messages.find((m) => m.role === 'assistant')
    expect(rpcAssistant?.text).toBe('OK')
    expect(rpcAssistant?.richWidgets).toEqual([
      {
        kind: 'gemini_web_follow_ups',
        widgetId: 'geminiweb_followup_rc_rpc_fu',
        items: [{ label: '需要继续吗？', query: '请继续。' }]
      }
    ])
  })

  it('handles attribute order, quotes, entities, > inside attrs, paired tags, deduplication, and empty tags', () => {
    const input = [
      'Answer body.',
      `<followup query='Compare a &gt; b &amp; &quot;c&quot;' label='Compare a > b' />`,
      '<FollowUp label="Same text" query="Same text"/>',
      '<FollowUp label="Same text" query="Same text"/>',
      '<FollowUp label="Details">Show full details</FollowUp>',
      '<FollowUp />'
    ].join('\n')

    const extracted = extractGeminiWebFollowUps(input)
    expect(extracted.text).toBe('Answer body.')
    expect(extracted.followUps).toEqual([
      { label: 'Compare a > b', query: 'Compare a > b & "c"' },
      { label: 'Same text', query: 'Same text' },
      { label: 'Details', query: 'Show full details' }
    ])
    expect(buildGeminiWebFollowUpWidget('cand_1', extracted.followUps)).toEqual({
      kind: 'gemini_web_follow_ups',
      widgetId: 'geminiweb_followup_cand_1',
      items: [
        { label: 'Compare a > b', query: 'Compare a > b & "c"' },
        { label: 'Same text', query: 'Same text' },
        { label: 'Details', query: 'Show full details' }
      ]
    })
  })

  it('preserves literal <FollowUp .../> tags inside fenced and inline Markdown code', () => {
    const input = [
      'Inline example: `<FollowUp label="inline" query="keep"/>` stays literal.',
      '',
      '```xml',
      '<FollowUp label="fenced" query="keep"/>',
      '```',
      '',
      '<FollowUp label="Real follow-up" query="Run this"/>'
    ].join('\n')

    const extracted = extractGeminiWebFollowUps(input)
    expect(extracted.text).toContain('`<FollowUp label="inline" query="keep"/>`')
    expect(extracted.text).toContain('```xml\n<FollowUp label="fenced" query="keep"/>\n```')
    expect(extracted.text).not.toContain('Real follow-up')
    expect(extracted.followUps).toEqual([{ label: 'Real follow-up', query: 'Run this' }])
  })

  it('hides incomplete trailing <FollowUp chunks during streaming and emits the widget once closed', () => {
    const acc = new GeminiWebStreamAccumulator()
    const partial = acc.push([[[['c_s', 'r_s', 'rc_s']], ['OK\n<FollowUp label="需要继']]])
    expect(partial?.text).toBe('OK')
    expect(partial?.richWidgets).toEqual([])

    const complete = acc.push([[[['c_s', 'r_s', 'rc_s']], ['OK\n<FollowUp label="需要继续吗？" query="请继续。"/>']]])
    expect(complete?.text).toBe('OK')
    expect(complete?.richWidgets).toEqual([
      {
        kind: 'gemini_web_follow_ups',
        widgetId: 'geminiweb_followup_rc_s',
        items: [{ label: '需要继续吗？', query: '请继续。' }]
      }
    ])

    const finalSnap = acc.snapshot(true)
    expect(finalSnap?.text).toBe('OK')
    expect(finalSnap?.richWidgets).toHaveLength(1)
  })

  it('turns trailing ElicitationsGroup tags into the same draft-insert widgets as FollowUp', () => {
    const acc = new GeminiWebStreamAccumulator()
    const snap = acc.push([[[['c_el', 'r_el', 'rc_el']], [
      '选一个方向。\n<ElicitationsGroup message="下一步"><Elicitation label="范围" query="列出具体范围"/></ElicitationsGroup>'
    ]]])
    expect(snap?.text).toBe('选一个方向。')
    expect(snap?.richWidgets).toEqual([
      {
        kind: 'gemini_web_follow_ups',
        widgetId: 'geminiweb_followup_rc_el',
        items: [{ label: '范围', query: '列出具体范围' }]
      }
    ])
  })

  it('preserves fenced code blank lines/trailing spaces and Markdown hard breaks when stripping tags (PR #344 review)', () => {
    const input = 'Intro  \n```js\nconst a = 1  \n\n\n\nconst b = 2\n```\n<FollowUp label="More" query="More?"/>'
    const extracted = extractGeminiWebFollowUps(input)
    expect(extracted.text).toBe('Intro  \n```js\nconst a = 1  \n\n\n\nconst b = 2\n```')
    expect(extracted.followUps).toEqual([{ label: 'More', query: 'More?' }])

    // Mid-message tag strips only its own line without touching surrounding hard breaks or distant blank lines.
    const mid = 'Line 1  \n<FollowUp label="Mid" query="Mid?"/>\nLine 2\n\n\nLine 3'
    const midOut = extractGeminiWebFollowUps(mid)
    expect(midOut.text).toBe('Line 1  \nLine 2\n\n\nLine 3')
    expect(midOut.followUps).toEqual([{ label: 'Mid', query: 'Mid?' }])

    // Inline tags clean only immediately adjacent horizontal spaces.
    const inline = extractGeminiWebFollowUps('Hello <FollowUp label="A" query="B"/> world')
    expect(inline.text).toBe('Hello world')
    expect(inline.followUps).toEqual([{ label: 'A', query: 'B' }])
  })

  it('never allows paired <FollowUp>...</FollowUp> to swallow multi-line prose, nested tags, or fenced code (PR #344 review)', () => {
    const prose = 'Use <FollowUp> like this.\n\nHere is a long explanation…\n\nAnd close with </FollowUp> at the end.'
    expect(extractGeminiWebFollowUps(prose)).toEqual({ text: prose, followUps: [] })

    const withFence = 'Use <FollowUp> tag.\n```xml\n</FollowUp>\n```\nMore text after.'
    expect(extractGeminiWebFollowUps(withFence)).toEqual({ text: withFence, followUps: [] })

    const withInlineCode = 'Use <FollowUp> with `code` </FollowUp> here.'
    expect(extractGeminiWebFollowUps(withInlineCode)).toEqual({ text: withInlineCode, followUps: [] })

    const withNestedTag = 'Use <FollowUp><b>bold</b></FollowUp> here.'
    expect(extractGeminiWebFollowUps(withNestedTag)).toEqual({ text: withNestedTag, followUps: [] })

    // Streaming prose mentioning <FollowUp> across lines must not be hidden.
    expect(extractGeminiWebFollowUps(prose, { streaming: true })).toEqual({ text: prose, followUps: [] })
  })

  it('strips C0 controls, bidi overrides, and lone surrogates from attrs and paired innerText, caps lengths, and avoids double-decoding entities', () => {
    const longLabel = 'L'.repeat(300)
    const longQuery = 'Q'.repeat(1200)
    const input = [
      'Body',
      `<FollowUp label="Hi\u0007\u202E\u2066\uD800there &amp;lt;ok&amp;gt;" query="Run\u0000\u061C\uDC00now"/>`,
      `<FollowUp label="Pair\u202A">Inner\u0007\u202E\uD800text\u2069</FollowUp>`,
      `<FollowUp label="${longLabel}" query="${longQuery}"/>`,
      `<FollowUp label="${'a'.repeat(239)}🚀" query="${'b'.repeat(999)}🚀"/>`
    ].join('\n')

    const extracted = extractGeminiWebFollowUps(input)
    expect(extracted.text).toBe('Body')
    expect(extracted.followUps[0]).toEqual({ label: 'Hithere &lt;ok&gt;', query: 'Runnow' })
    expect(extracted.followUps[1]).toEqual({ label: 'Pair', query: 'Innertext' })
    expect(extracted.followUps[2]!.label.length).toBe(240)
    expect(extracted.followUps[2]!.query.length).toBe(1000)
    // Surrogate pair at the cap boundary must not be split into a lone surrogate.
    const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    expect(loneSurrogateRe.test(extracted.followUps[3]!.label)).toBe(false)
    expect(loneSurrogateRe.test(extracted.followUps[3]!.query)).toBe(false)
    expect(extracted.followUps[3]!.label.length).toBeLessThanOrEqual(240)
    expect(extracted.followUps[3]!.query.length).toBeLessThanOrEqual(1000)
  })

  it('stays single-pass (linear work) on adversarial unclosed <FollowUp inputs while still parsing valid tags after broken ones', () => {
    // Deterministic structural guard instead of a wall-clock budget: the cached
    // `nextGt` cursor must search for '>' once per call (independent of tag count),
    // never rescan a 4 KiB tag window per unclosed `<FollowUp`, and never copy more
    // than the input length in slices.
    const measureWork = (input: string) => {
      let gtSearches = 0
      let sliceCalls = 0
      let slicedChars = 0
      const indexOfSpy = vi.spyOn(String.prototype, 'indexOf')
      const sliceSpy = vi.spyOn(String.prototype, 'slice')
      try {
        const result = extractGeminiWebFollowUps(input)
        for (const call of indexOfSpy.mock.calls) {
          if (call[0] === '>') gtSearches += 1
        }
        sliceCalls = sliceSpy.mock.calls.length
        for (const res of sliceSpy.mock.results) {
          if (res.type === 'return' && typeof res.value === 'string') slicedChars += res.value.length
        }
        return { result, gtSearches, sliceCalls, slicedChars }
      } finally {
        indexOfSpy.mockRestore()
        sliceSpy.mockRestore()
      }
    }

    const noGt = '<FollowUp label="'.repeat(50_000)
    const noGtWork = measureWork(noGt)
    const noGtSmallWork = measureWork('<FollowUp label="'.repeat(1_000))
    expect(noGtWork.result.followUps).toEqual([])
    expect(noGtWork.result.text.length).toBe(noGt.length)
    // One cached '>' lookup and O(1) slices regardless of how many unclosed tags precede it.
    expect(noGtWork.gtSearches).toBe(1)
    expect(noGtWork.sliceCalls).toBe(noGtSmallWork.sliceCalls)
    expect(noGtWork.sliceCalls).toBeLessThanOrEqual(4)

    const withDistantGt = `${'<FollowUp label="'.repeat(50_000)}${'x'.repeat(5_000)}>`
    const distantWork = measureWork(withDistantGt)
    const distantSmallWork = measureWork(`${'<FollowUp label="'.repeat(1_000)}${'x'.repeat(5_000)}>`)
    expect(distantWork.result.followUps).toEqual([])
    expect(distantWork.result.text.length).toBe(withDistantGt.length)
    expect(distantWork.gtSearches).toBe(1)
    expect(distantSmallWork.gtSearches).toBe(1)
    // O(1) advance per unclosed tag copies each char at most once; rescanning the
    // 4 KiB tag window per tag copies ~1.5x the input on this shape.
    expect(distantWork.slicedChars).toBeLessThanOrEqual(withDistantGt.length)

    const withDistantFence = `${'<FollowUp label="'.repeat(500)}\n\`\`\`xml\n<FollowUp label="fenced" query="keep"/>\n\`\`\``
    const resFence = extractGeminiWebFollowUps(withDistantFence)
    expect(resFence.followUps).toEqual([])
    expect(resFence.text).toBe(withDistantFence)

    const brokenThenValid = 'Text <FollowUp broken\n<FollowUp label="Next" query="Go next"/>'
    const res3 = extractGeminiWebFollowUps(brokenThenValid)
    expect(res3.text).toBe('Text <FollowUp broken')
    expect(res3.followUps).toEqual([{ label: 'Next', query: 'Go next' }])
  })
})

