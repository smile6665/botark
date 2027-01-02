import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Check, Copy, Link2 } from "lucide-react"
import type { MuseInviteSnapshot } from "@shared/ipc"
import { EmptyLine, Section } from "@/components/info/Section"
import { Button } from "@/components/ui/Button"
import { TextInput } from "@/components/ui/Field"
import { IconButton } from "@/components/ui/IconButton"
import { RefreshButton } from "@/components/muse/RefreshButton"
import { getBridge } from "@/lib/bridge"
import { t } from "@/lib/i18n"
import { cleanSidebarError, isOnlineAccountStatus } from "@/lib/sidebarCompat"
import { useBotStore } from "@/store/botStore"

export function InviteSection({ accountId }: { accountId: string }) {
  return <AccountInviteSection key={accountId} accountId={accountId} />
}

function AccountInviteSection({ accountId }: { accountId: string }) {
  useDesktopLocale()
  const [snap, setSnap] = useState<MuseInviteSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState<"code" | "share" | null>(null)
  const [redeemCode, setRedeemCode] = useState("")
  const [redeemBusy, setRedeemBusy] = useState(false)
  const [redeemMsg, setRedeemMsg] = useState<string>()
  const connected = useBotStore((s) => isOnlineAccountStatus(s.accounts[accountId]?.status))
  const request = useRef(0)
  const mounted = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const refresh = useCallback(async () => {
    if (!mounted.current) return
    const muse = getBridge()?.muse
    if (!muse?.refreshInvite) return
    const version = ++request.current
    const current = () => mounted.current && request.current === version
    setLoading(true)
    setError(undefined)
    try {
      const next = await muse.refreshInvite(accountId)
      if (!current()) return
      setSnap(next)
      if (next.error) setError(cleanSidebarError(next.error))
    } catch (err) {
      if (current()) setError(cleanSidebarError(err))
    } finally {
      if (current()) setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    if (connected) void refresh()
    else setLoading(false)
    return () => { request.current++ }
  }, [refresh, connected])

  useEffect(() => {
    const muse = getBridge()?.muse
    if (!muse?.onEvent) return
    return muse.onEvent((event) => {
      if (event.type === "invite" && event.accountId === accountId) setSnap(event.snapshot)
    })
  }, [accountId])

  const copy = async (kind: "code" | "share") => {
    const text =
      kind === "code"
        ? snap?.code || ""
        : snap?.shareText || [snap?.code, snap?.inviteLink].filter(Boolean).join("\n")
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(kind)
      window.setTimeout(() => setCopied(null), 1500)
    } catch {
      if (mounted.current) setError(t("Clipboard unavailable"))
    }
  }

  const redeem = async () => {
    if (redeemBusy) return
    const muse = getBridge()?.muse
    if (!muse?.redeemInvite || !snap?.inviteCodeEntryAvailable) return
    setRedeemBusy(true)
    setRedeemMsg(undefined)
    try {
      const result = await muse.redeemInvite(accountId, redeemCode)
      if (!mounted.current) return
      setRedeemMsg(result.message)
      if (result.openSettings) {
        void muse.openExternal?.("https://muse.ai/")
      }
      if (result.ok) {
        setRedeemCode("")
        await refresh()
      }
    } catch (err) {
      if (mounted.current) setRedeemMsg(err instanceof Error ? err.message : String(err))
    } finally {
      if (mounted.current) setRedeemBusy(false)
    }
  }

  const remaining =
    typeof snap?.usesRemaining === "number" && typeof snap?.maxUses === "number"
      ? snap.usesRemaining + " / " + snap.maxUses
      : typeof snap?.usesRemaining === "number"
        ? String(snap.usesRemaining)
        : null

  return (
    <Section title={desktopCopy("邀请码", "Invitation code")} action={<RefreshButton loading={loading} onClick={() => void refresh()} />}>
      {error && <p className="pb-1 text-[12px] text-status-error">{desktopNotice(error)}</p>}
      {!snap || (snap.error && !snap.code) ? (
        <EmptyLine>{loading ? desktopCopy("加载邀请信息…", "Loading invitation information…") : desktopCopy("暂无邀请信息", "No invitation information available")}</EmptyLine>
      ) : (
        <div className="flex flex-col gap-3 py-0.5">
          {snap.title && <p className="text-[13px] font-medium text-ink">{snap.title}</p>}
          {snap.subtitle && <p className="text-[12px] text-ink-secondary">{snap.subtitle}</p>}
          {snap.reward?.title && (
            <div className="rounded-lg bg-hover/60 px-2.5 py-2">
              <p className="text-[12px] font-medium text-ink">{snap.reward.title}</p>
              {snap.reward.body && (
                <p className="mt-0.5 text-[12px] text-ink-secondary">{snap.reward.body}</p>
              )}
            </div>
          )}
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line/60 px-2.5 py-2">
            <div className="min-w-0">
              <p className="text-[11px] text-ink-muted">{desktopCopy("你的邀请码", "Your invitation code")}</p>
              <p className="truncate font-mono text-[14px] tracking-wide text-ink">
                {snap.code || "—"}
              </p>
              {remaining && (
                <p className="mt-0.5 text-[11px] text-ink-secondary">{desktopCopy("剩余次数 ", "Remaining ")}{remaining}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <IconButton
                label={copied === "code" ? t('Copied') : t('Copy Code')}
                disabled={!snap.code}
                onClick={() => void copy("code")}
              >
                {copied === "code" ? <Check className="text-status-online" /> : <Copy />}
              </IconButton>
              <IconButton
                label={copied === "share" ? t('Copied') : t('Copy share link')}
                disabled={!snap.code && !snap.inviteLink}
                onClick={() => void copy("share")}
              >
                {copied === "share" ? <Check className="text-status-online" /> : <Link2 />}
              </IconButton>
            </div>
          </div>
          <div>
            <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">{desktopCopy("兑换好友码", "Redeem a friend’s code")}</p>
            {snap.inviteCodeEntryAvailable ? (
              <div className="flex flex-col gap-2">
                {snap.redeemSubtitle && (
                  <p className="text-[12px] text-ink-secondary">{snap.redeemSubtitle}</p>
                )}
                <div className="flex gap-2">
                  <TextInput
                    value={redeemCode}
                    onChange={(e) => setRedeemCode(e.target.value.toUpperCase())}
                    placeholder={desktopCopy("输入邀请码", "Enter invitation code")}
                    aria-label={desktopCopy("好友邀请码", "Friend’s invitation code")}
                    disabled={redeemBusy}
                    className="font-mono uppercase"
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={redeemBusy || redeemCode.trim().length < 4}
                    onClick={() => void redeem()}
                  >{desktopCopy("兑换", "Redeem")}</Button>
                </div>
              </div>
            ) : (
              <div className="rounded-lg bg-sunken/50 px-2.5 py-2">
                <TextInput
                  value=""
                  placeholder={desktopCopy("本账号已兑换过，入口已关闭", "This account has already redeemed a code.")}
                  disabled
                  aria-label={desktopCopy("兑换入口不可用", "Invites can’t be redeemed here.")}
                />
                <p className="mt-1.5 text-[11px] text-ink-muted">
                  {snap.hasRedeemedInviteCode
                    ? desktopCopy("每个账号只能兑换一次好友邀请码。", "Each account can redeem one friend’s invitation code.")
                    : desktopCopy("当前账号不可兑换邀请码。", "This account can’t redeem an invitation code.")}
                </p>
              </div>
            )}
            {redeemMsg && <p className="mt-1.5 text-[12px] text-ink-secondary">{redeemMsg}</p>}
          </div>
        </div>
      )}
    </Section>
  )
}
