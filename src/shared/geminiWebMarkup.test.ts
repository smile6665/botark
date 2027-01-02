import { describe, expect, it } from 'vitest'
import { splitGeminiWebFollowUps, withGeminiWebFollowUpsWidget } from './geminiWebMarkup'

describe('splitGeminiWebFollowUps', () => {
  const userSample = '好的，我可以帮你。<FollowUp label="想看看我能帮你处理哪类具体任务吗？" query="列出你能帮我做的具体工作流和调试支持范围。"/>'

  it('extracts trailing FollowUp tags cleanly across every single-character streaming split', () => {
    const expectedText = '好的，我可以帮你。'
    for (let i = 1; i <= userSample.length; i += 1) {
      const chunk = userSample.slice(0, i)
      const res = splitGeminiWebFollowUps(chunk, 'streaming')
      expect(res.text.includes('<FollowUp')).toBe(false)
      expect(res.text.includes('<F')).toBe(false)
      if (i < userSample.length) {
        expect(res.text).toBe(expectedText.slice(0, Math.min(i, expectedText.length)))
        expect(res.followUps).toEqual([])
      } else {
        expect(res.text).toBe(expectedText)
        expect(res.followUps).toEqual([{
          label: '想看看我能帮你处理哪类具体任务吗？',
          query: '列出你能帮我做的具体工作流和调试支持范围。'
        }])
      }
    }
  })

  it('supports reversed attributes, multiple FollowUp tags, pure-tag replies, and ElicitationsGroup', () => {
    const multi = 'Answer.\n<FollowUp query="q1 &amp; more" label="First"/>\n<FollowUp label="Second" query="q2"/>'
    expect(splitGeminiWebFollowUps(multi, 'final')).toEqual({
      text: 'Answer.',
      followUps: [
        { label: 'First', query: 'q1 & more' },
        { label: 'Second', query: 'q2' }
      ]
    })

    const pure = '<FollowUp label="Only chip" query="Run this"/>'
    expect(splitGeminiWebFollowUps(pure, 'final')).toEqual({
      text: '',
      followUps: [{ label: 'Only chip', query: 'Run this' }]
    })

    const group = 'Summary\n<ElicitationsGroup message="Next"><Elicitation label="A" query="Ask A"/><Elicitation label="B" query="Ask B"/></ElicitationsGroup>'
    expect(splitGeminiWebFollowUps(group, 'final')).toEqual({
      text: 'Summary',
      followUps: [
        { label: 'A', query: 'Ask A' },
        { label: 'B', query: 'Ask B' }
      ]
    })
  })

  it('preserves tags inside fenced code blocks, inline code, blockquotes, and malformed final tags', () => {
    const fenced = 'Example:\n```jsx\n<FollowUp label="a" query="b"/>\n```'
    expect(splitGeminiWebFollowUps(fenced, 'final')).toEqual({ text: fenced, followUps: [] })

    const inline = 'Use `<FollowUp label="a" query="b"/>`'
    expect(splitGeminiWebFollowUps(inline, 'final')).toEqual({ text: inline, followUps: [] })

    const quoted = '> <FollowUp label="a" query="b"/>'
    expect(splitGeminiWebFollowUps(quoted, 'final')).toEqual({ text: quoted, followUps: [] })

    const malformed = 'Done <FollowUp label="missing query"/>'
    expect(splitGeminiWebFollowUps(malformed, 'final')).toEqual({ text: malformed, followUps: [] })

    // Streaming false-positive recovers as soon as text proves it is not FollowUp
    expect(splitGeminiWebFollowUps('Use <For', 'streaming').text).toBe('Use <For')
  })

  it('handles adjacent FollowUp tags, newline-separated pairs, ElicitationsGroup streaming, and < inside attributes without leaking', () => {
    const samples = [
      '好的\n<FollowUp label="A" query="qA"/>\n<FollowUp label="B" query="qB"/>',
      '好的<FollowUp label="A" query="qA"/><FollowUp label="B" query="qB"/>',
      '总结\n<ElicitationsGroup message="继续"><Elicitation label="A" query="Ask A"/></ElicitationsGroup>',
      '结论<FollowUp label="比较 1 < 2" query="解释 1 < 2 的原因"/>'
    ]
    for (const sample of samples) {
      for (let i = 1; i <= sample.length; i += 1) {
        const res = splitGeminiWebFollowUps(sample.slice(0, i), 'streaming')
        expect(res.text).not.toMatch(/<(?:FollowUp|ElicitationsGroup|Elicitation)\b/)
      }
      const fin = splitGeminiWebFollowUps(sample, 'final')
      expect(fin.text).not.toMatch(/<(?:FollowUp|ElicitationsGroup|Elicitation)\b/)
      expect(fin.followUps.length).toBeGreaterThan(0)
    }
  })
})

describe('withGeminiWebFollowUpsWidget', () => {
  it('keeps protocol draft-insert widgets when the visible text no longer contains tags', () => {
    const existing = [{
      kind: 'gemini_web_follow_ups' as const,
      widgetId: 'geminiweb_followup_rc_1',
      items: [{ label: '继续', query: '请继续' }]
    }]
    expect(withGeminiWebFollowUpsWidget('reply_followups', existing, [])).toEqual(existing)
  })
})
