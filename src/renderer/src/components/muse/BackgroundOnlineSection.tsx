import { useEffect, useState } from 'react'
import { Section } from '@/components/info/Section'
import { SwitchPill } from '@/components/ui/Controls'
import { getBridge } from '@/lib/bridge'
import { desktopCopy } from '@/lib/desktopCopy'

/**
 * Muse「后台保持在线」。默认关：用到才连，闲置 10 分钟断开，不叫醒云端 VM。
 * 打开后恢复常驻连接（审批、定时任务回复实时推送，但会持续耗流量）。
 */
export function BackgroundOnlineSection({ accountId }: { accountId: string }) {
  const muse = getBridge()?.muse
  const [on, setOn] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    setOn(null)
    void muse?.getBackgroundOnline?.(accountId).then((value) => {
      if (!cancelled) setOn(value)
    }, () => undefined)
    return () => {
      cancelled = true
    }
  }, [accountId, muse])

  if (!muse?.getBackgroundOnline || !muse.setBackgroundOnline) return null
  const title = desktopCopy('后台保持在线', 'Stay online in background')
  return (
    <Section title={title}>
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs leading-5 text-ink-muted">
          {on
            ? desktopCopy(
                '已开：一直连着 Muse，审批和定时任务回复实时弹出，但会持续耗流量。',
                'On: stays connected; approvals and scheduled replies arrive live, but it keeps using data.'
              )
            : desktopCopy(
                '已关：用到才连，闲置 10 分钟断开，不叫醒云端电脑。断开期间的回复和待审批，打开时再同步。',
                'Off: connects when used and disconnects after 10 idle minutes. Replies and approvals sync when you open it.'
              )}
        </p>
        <SwitchPill
          checked={Boolean(on)}
          disabled={on === null}
          aria-label={title}
          onCheckedChange={(next) => {
            setOn(next)
            void muse.setBackgroundOnline!(accountId, next).catch(() => setOn(!next))
          }}
        />
      </div>
    </Section>
  )
}
