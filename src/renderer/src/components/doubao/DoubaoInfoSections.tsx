import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useEffect, useState } from 'react'
import { Pencil, Trash2 } from 'lucide-react'
import type { DoubaoConfig, DoubaoDraft, DoubaoSession } from '@shared/doubao'
import { Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { doubaoField } from './DoubaoConnectForm'

export function DoubaoInfoSections({ bot }: { bot: Bot }) {
  useDesktopLocale()
  const t = useT()
  const api = getBridge()?.doubao
  const accountId = bot.activeAccountId
  const status = useBotStore((s) => s.accounts[accountId]?.status)
  const typing = useBotStore((s) => s.typing[bot.id])
  const [config, setConfig] = useState<DoubaoConfig | null>(null)
  const [sessions, setSessions] = useState<DoubaoSession[]>([])
  const [instruction, setInstruction] = useState('')
  const [editingTitle, setEditingTitle] = useState<{ id: string; title: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let active = true
    api?.config(accountId).then((value) => {
      if (active) { setConfig(value); setInstruction(value?.systemInstruction ?? '') }
    }).catch((e) => { if (active) setError(String(e)) })
    return () => { active = false }
  }, [api, accountId])
  useEffect(() => {
    let active = true
    api?.listSessions(accountId).then((items) => { if (active) setSessions(items) })
      .catch((e) => { if (active) setError(String(e)) })
    return () => { active = false }
  }, [api, accountId, bot.activeSessionId, typing, status, revision])
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await action(); refresh((v) => v + 1) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  const save = (patch: DoubaoDraft) => void run(async () => { if (api) setConfig(await api.configure(accountId, patch)) })
  return <>
    <Section title="Doubao">
      {config && <fieldset disabled={busy} className="space-y-2 text-xs">
        <Select aria-label={t('Model')} value={config.model} onValueChange={(model) => save({ model })}
          options={config.models.map((item) => ({ value: item.id, label: item.label, description: item.id }))} />
        <label className="block">{t('System instruction')}
          <textarea className={doubaoField} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
        </label>
        <Button size="sm" disabled={busy || instruction === config.systemInstruction}
          onClick={() => save({ systemInstruction: instruction })}>{t('Save')}</Button>
      </fieldset>}
      {error && <p role="alert" className="text-xs text-status-error">{desktopNotice(error)}</p>}
    </Section>
    <Section title={t('Conversations')} count={sessions.length}>
      <ul className="space-y-1 text-xs">
        {sessions.map((session) => <li key={session.id} className="flex items-center gap-1">
          {editingTitle?.id === session.id ? <form className="flex min-w-0 flex-1 gap-1" onSubmit={(event) => {
            event.preventDefault()
            if (!api) return
            void run(async () => {
              await api.renameSession(accountId, session.id, editingTitle.title)
              setEditingTitle(null)
            })
          }}>
            <input autoFocus aria-label={t('Conversation title')} className={doubaoField} value={editingTitle.title}
              onChange={(e) => setEditingTitle({ id: session.id, title: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Escape') setEditingTitle(null) }} />
            <Button size="sm" type="submit" disabled={busy || !editingTitle.title.trim()}>{t('Save')}</Button>
          </form> : <>
          <button className="min-w-0 flex-1 truncate rounded px-2 py-1 text-left hover:bg-hover aria-current:font-semibold"
            aria-current={session.id === bot.activeSessionId} disabled={busy || typing} title={session.title}
            onClick={() => void run(() => useBotStore.getState().switchDoubaoSession(bot.id, session.id))}>{session.title}</button>
          <IconButton label={t('Rename')} disabled={busy} onClick={() => setEditingTitle({ id: session.id, title: session.title })}>
            <Pencil />
          </IconButton>
          </>}
          <IconButton tone="danger" label={t('Delete')} disabled={busy || typing} onClick={() => {
            if (!api || !window.confirm(t('Delete this conversation?'))) return
            void run(() => useBotStore.getState().deleteDoubaoSession(bot.id, session.id))
          }}>
            <Trash2 />
          </IconButton>
        </li>)}
      </ul>
    </Section>
  </>
}
