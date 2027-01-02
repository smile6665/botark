import { useState } from 'react'
import { getPlatform } from '@adapters/platforms'
import { Button } from '@/components/ui/Button'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { getBridge } from '@/lib/bridge'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'

interface FoConnectFormProps {
  accountId: string
  onConnected: (info: { handle: string; displayName: string; conversationId?: string }) => void
}

/**
 * Connect Fo by Wajo with a Wajo API key (`wak_…`, OG Fo plan or higher).
 * The key is verified in the main process and stored in the encrypted
 * vault; it never comes back to the renderer.
 */
export function FoConnectForm({ accountId, onConnected }: FoConnectFormProps) {
  useDesktopLocale()
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    const fo = getBridge()?.fo
    if (!fo?.configure) {
      setError(desktopCopy('请在 Electron 桌面端中连接 Fo。', 'Connect Fo in the desktop app.'))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const status = await fo.configure({ accountId, apiKey: apiKey.trim() })
      if (!status.signedIn) {
        setError(
          status.detail ||
            desktopCopy('无法连接 Fo，请检查 API Key。', 'Could not connect Fo. Check the API key.')
        )
        return
      }
      setApiKey('')
      onConnected({
        handle: status.handle || 'Fo · Wajo',
        displayName: status.displayName || 'Fo',
        ...(status.conversationId ? { conversationId: status.conversationId } : {})
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const inputClass =
    'h-9 w-full rounded-lg border border-line bg-surface px-2.5 text-[13px] text-ink outline-none focus:border-accent-600'

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3 pt-1">
      <div className="flex items-center gap-2">
        <PlatformGlyph platform={getPlatform('fo')} size="sm" className="size-4" />
        <span className="text-[13.5px] font-semibold text-ink">
          {desktopCopy('通过官方 MCP 连接 Fo', 'Fo via its official MCP server')}
        </span>
      </div>
      <p className="text-[12px] leading-relaxed text-ink-secondary">
        {desktopCopy(
          '粘贴 Wajo API Key（wak_…，需 OG Fo 或更高套餐）。密钥经主进程验证后加密保存，Fo 的通话、邮件与任务审批仍在 Wajo 中处理。',
          'Paste your Wajo API key (wak_…, OG Fo plan or higher). It is verified in the main process and stored encrypted. Fo approvals for calls, email and purchases stay in Wajo.'
        )}
      </p>
      <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-muted">
        {desktopCopy('Wajo API Key', 'Wajo API key')}
        <input
          type="password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder="wak_…"
          spellCheck={false}
          autoComplete="off"
          className={inputClass}
        />
      </label>
      {error && (
        <p role="alert" className="text-[12px] text-status-error">
          {desktopNotice(error)}
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={busy || !apiKey.trim()}>
          {busy ? desktopCopy('正在连接…', 'Connecting…') : desktopCopy('连接并继续', 'Connect & Continue')}
        </Button>
      </div>
    </form>
  )
}
