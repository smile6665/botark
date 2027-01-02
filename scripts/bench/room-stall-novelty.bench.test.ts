import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'
import type { RoomMember, RoomMessage } from '@/rooms/model'
import { hasObservableProgress } from '@/rooms/roomStallReminder'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

const MEMBERS: readonly RoomMember[] = [
  { botId: 'alpha', accountId: 'acc-alpha', platform: 'grok', name: 'Alpha', cursor: 0 },
  { botId: 'beta', accountId: 'acc-beta', platform: 'gemini', name: 'Beta', cursor: 0 },
  { botId: 'gamma', accountId: 'acc-gamma', platform: 'meta-muse', name: 'Gamma', cursor: 0 }
] as unknown as readonly RoomMember[]

const CJK_TOPICS = [
  '连接池回收策略', '代理握手超时', '退避计时器重置', '跨平台路径分隔符', '时区格式化',
  '端到端用例稳定性', '会话恢复游标', '消息去重窗口', '流式帧排序', '密钥脱敏规则',
  '房间记忆压缩', '桌面通知节流', '移动端快照增量', '令牌撤销广播', '审批超时兜底',
  '剪贴板历史清理', '附件预签名上传', '窗口焦点恢复', '托盘菜单刷新', '快捷键冲突检测',
  '日志轮转归档', '本地数据库迁移', '离线包指纹校验', '二维码配对过期', '语音转写分段',
  '代码块高亮缓存', '长文本折叠阈值', '引用跳转定位', '草稿自动保存', '多账号隔离分区'
]

function buildCjkReply(i: number): string {
  const t = (k: number): string => CJK_TOPICS[(((i * k + k * 3) % CJK_TOPICS.length) + CJK_TOPICS.length) % CJK_TOPICS.length]!
  return [
    `第 ${i} 轮我们重点排查了${t(1)}：当上游返回 ${500 + (i % 6)} 响应时，${t(7)}的状态没有在连接池重建之前清零，导致后续请求沿用了旧的窗口（样本 ${i * 17 + 3}）。`,
    `建议在 \`src/main/net/module_${i % 9}.ts\` 里把${t(11)}的重置时机前移到关闭回调，并补充一个针对${t(13)}的单元测试。@Beta 请复核一下这个方案是否覆盖了并发取消的场景。`,
    `另外，日志里 \`session_${i}\` 的 RTT 从 ${30 + (i % 20)}ms 上升到 ${200 + i * 3}ms，主要是${t(17)}阶段重复解析了配置；按 accountId 缓存并在变更时失效即可消除尖峰。`,
    `针对${t(19)}的实测数据：第一轮 ${41 + (i % 7)}ms，第二轮 ${43 + (i % 11)}ms，第三轮 ${39 + (i % 13)}ms；修复后稳定在 ${9 + (i % 5)}ms，错误率降到 ${(i % 4) * 0.1}%。`,
    `补充结论 ${i}：为了让${t(23)}与${t(29)}在 Windows、macOS 和 Linux 上表现一致，还需要分别验证 ${1000 + i} 号用例集的边界输入与异常分支。`
  ].join('\n\n')
}

function buildEnglishReply(i: number): string {
  return [
    `## Analysis round ${i}: retry backoff and connection pool`,
    'We traced the retry loop and found that on HTTP 502 responses the backoff timer was not reset before the connection pool was rebuilt. @Beta please review whether moving the reset into the socket close callback covers concurrent cancellation.',
    `- Observed RTT for session_${i} jumped from 42ms to 310ms during proxy handshake.`,
    '- Parsing the proxy config once per accountId and invalidating on change removes the spike.',
    `- Benchmark notes: see \`scripts/bench/retry.bench.test.ts\` and https://example.com/specs/retry-${i} for the raw numbers.`,
    '',
    ...Array.from(
      { length: 6 },
      (_, k) =>
        `Paragraph ${k}: In iteration ${i}.${k}, the scheduler drained ${120 + k} queued tasks while keeping memory flat at ${64 + k} MiB and zero dropped frames across all 16 connected peers.`
    )
  ].join('\n')
}

function makeMessage(id: string, authorIndex: number, text: string, at: number): RoomMessage {
  const member = MEMBERS[authorIndex % MEMBERS.length]!
  return {
    id,
    author: member.name,
    authorBotId: member.botId,
    text,
    createdAt: at
  } as RoomMessage
}

function benchRollingTurns(
  builder: (i: number) => string,
  turns: number
): { ms: number; progressed: number; work: number } {
  const history: RoomMessage[] = Array.from({ length: 12 }, (_, i) =>
    makeMessage(`seed_${i}`, i, builder(i), 1_700_000_000_000 + i * 1_000)
  )
  const posts = Array.from({ length: turns }, (_, t) =>
    makeMessage(`post_${t}`, t + 2, builder(30 + t), 1_700_000_100_000 + t * 1_000)
  )
  let work = 0
  for (const post of posts) work += post.text.length

  // Warmup on an identical rolling window so JIT compilation is not charged to the sample.
  {
    const warm = [...history]
    for (let t = 0; t < 8; t++) {
      hasObservableProgress(posts[t]!, {
        isFinalDeliverable: false,
        isToolAction: false,
        members: MEMBERS,
        priorMessages: warm
      })
      warm.push(posts[t]!)
    }
  }

  const messages = [...history]
  let progressed = 0
  const start = performance.now()
  for (const post of posts) {
    if (
      hasObservableProgress(post, {
        isFinalDeliverable: false,
        isToolAction: false,
        members: MEMBERS,
        priorMessages: messages
      })
    ) {
      progressed++
    }
    messages.push(post)
  }
  return { ms: performance.now() - start, progressed, work }
}

it('bench: evaluates stall novelty over 40 rolling CJK room turns with a 10-message window', () => {
  const turns = 40
  const { ms, progressed, work } = benchRollingTurns(buildCjkReply, turns)
  expect(progressed).toBe(turns)
  record('room_stall_novelty_cjk_40turns_ms', ms, work, 0, { turns, window: 10 })
})

it('bench: evaluates stall novelty over 40 rolling English room turns with a 10-message window', () => {
  const turns = 40
  const { ms, progressed, work } = benchRollingTurns(buildEnglishReply, turns)
  expect(progressed).toBe(turns)
  record('room_stall_novelty_english_40turns_ms', ms, work, 0, { turns, window: 10 })
})

it('bench: detects rephrased CJK stall repeats across 40 turns', () => {
  const priors = Array.from({ length: 10 }, (_, i) =>
    makeMessage(`seed_${i}`, i, buildCjkReply(i), 1_700_000_000_000 + i * 1_000)
  )
  const rephrased = makeMessage(
    'repeat',
    2,
    buildCjkReply(3).replace('请复核', '麻烦复核').replace('。', '！'),
    1_700_000_100_000
  )
  const ctx = { isFinalDeliverable: false, isToolAction: false, members: MEMBERS, priorMessages: priors }
  for (let i = 0; i < 8; i++) hasObservableProgress(rephrased, ctx)
  let stalled = 0
  const start = performance.now()
  for (let t = 0; t < 40; t++) {
    if (!hasObservableProgress(rephrased, ctx)) stalled++
  }
  const ms = performance.now() - start
  expect(stalled).toBe(40)
  record('room_stall_novelty_cjk_repeat_40turns_ms', ms, rephrased.text.length * 40, 0, { turns: 40, window: 10 })
})
