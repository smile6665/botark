import { RoomDndNotice } from '@/rooms/RoomSidebarList'
import { type KeyboardEvent } from 'react'
import { Plus, Search, Settings } from 'lucide-react'
import { hasSeenOnboarding } from '@/components/onboarding/onboardingState'
import {
  ArkDrawerToggleSvg,
  ArkMobileLinkSvg,
  ArkPromptSparkSvg
} from '@/components/ui/ArkGlyphs'
import { GrokBotMark } from '@/components/ui/GrokBotMark'
import { IconButton } from '@/components/ui/IconButton'
import { t, useT } from '@/lib/i18n'
import { runtimePlatform } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { WorkspaceNavButton } from '@/components/sidebar/WorkspaceNavButton'
import { ProjectsNavButton } from '@/projects/ProjectsNavButton'
import { LiveRunsNavButton } from '@/components/sidebar/LiveRunsNavButton'
import { defaultSettingsTabForPlatform } from '@/components/settings/settingsTabs'
import { BotList } from './BotList'
import { PeerList } from '@/components/peers/PeerList'

interface SidebarProps {
  onAddBot: () => void
}

function BrandMark() {
  return (
    <span className="grid size-6 place-items-center" aria-hidden>
      <GrokBotMark seed="bothub-brand" shape="blob" color="black" sizePx={22} followPointer />
    </span>
  )
}

export function Sidebar({ onAddBot }: SidebarProps) {
  const tr = useT()
  const openPalette = useBotStore((s) => s.openPalette)
  const sidebarCollapsed = useBotStore((s) => s.sidebarCollapsed)
  const toggleSidebarCollapsed = useBotStore((s) => s.toggleSidebarCollapsed)
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const onboardingOpen = useBotStore((s) => s.onboardingOpen)
  const setOnboardingOpen = useBotStore((s) => s.setOnboardingOpen)
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')
  const selectedPlatformId = useBotStore(
    (s) => s.bots.find((b) => b.id === s.selectedBotId)?.platformId
  )
  const unseenGuide = !onboardingOpen && !hasSeenOnboarding()

  const defaultSettingsTab = defaultSettingsTabForPlatform(selectedPlatformId)

  // Typing while the sidebar has focus starts a search.
  const typeToSearch = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.key.length !== 1 || event.key === ' ' || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea')) return
    event.preventDefault()
    openPalette(event.key)
  }

  if (sidebarCollapsed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center" onKeyDown={typeToSearch}>
        {!isClaude && (
          <div
            className={cn(
              'drag-region h-[42px] w-full shrink-0',
              runtimePlatform !== 'darwin' && 'window-controls-start'
            )}
          />
        )}
        <div className={cn('flex min-h-0 w-full flex-1 flex-col items-center px-1.5 pb-2', isClaude ? 'pt-2.5' : 'pt-1')}>
          <WorkspaceNavButton compact />
          <ProjectsNavButton compact />
          <LiveRunsNavButton compact />
          {isClaude && <div aria-hidden className="my-1.5 h-px w-6 bg-line" />}
          <BotList />
          <PeerList compact />
          <RoomDndNotice />
        </div>
        <div className={cn('no-drag flex shrink-0 flex-col items-center gap-1.5 pb-3 pt-1', isClaude && 'w-full border-t border-line pt-2')}>
          <IconButton
            round
            label={t('Expand sidebar')}
            onClick={toggleSidebarCollapsed}
            className={cn(isClaude && 'size-9 rounded-lg border border-line bg-surface text-ink-secondary hover:bg-surface-hover hover:text-ink')}
          >
            <ArkDrawerToggleSvg side="left" />
          </IconButton>
          <IconButton
            round
            label={t('New bot')}
            shortcut={shortcutLabel('N')}
            onClick={onAddBot}
            className={cn(isClaude && 'size-8 rounded-lg border-transparent bg-transparent text-ink-muted hover:bg-surface-hover hover:text-ink')}
          >
            <Plus />
          </IconButton>
          <span className="relative">
            <IconButton
              round
              active={onboardingOpen}
              label={tr("Open onboarding guide")}
              onClick={() => setOnboardingOpen(true)}
              className={cn(isClaude && 'size-9 rounded-lg border-transparent bg-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink')}
            >
              <ArkPromptSparkSvg />
            </IconButton>
            {unseenGuide && (
              <span
                aria-hidden
                className="pointer-events-none absolute top-0.5 right-0.5 size-2 rounded-full bg-accent-600 ring-2 ring-surface"
              />
            )}
          </span>
          <IconButton
            round
            active={settingsOpen}
            label={tr("Settings & accounts")}
            onClick={() => setSettingsOpen(!settingsOpen, settingsOpen ? undefined : defaultSettingsTab)}
            className={cn(isClaude && 'size-9 rounded-lg border-transparent bg-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink')}
          >
            <Settings />
          </IconButton>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={typeToSearch}>
      <header
        className={cn(
          'drag-region flex shrink-0 items-center gap-1.5 px-3',
          isClaude ? 'h-[52px] border-b border-line' : 'h-[54px] pt-1.5',
          !isClaude && runtimePlatform === 'darwin' && 'pl-[78px]',
          !isClaude && runtimePlatform !== 'darwin' && 'window-controls-start'
        )}
      >
        <div className="no-drag ml-auto flex shrink-0 items-center gap-0.5">
          <IconButton
            round
            label={t('Collapse sidebar')}
            onClick={toggleSidebarCollapsed}
            className={cn(isClaude && 'size-8 rounded-lg border border-line bg-surface text-ink-secondary hover:bg-surface-hover')}
          >
            <ArkDrawerToggleSvg side="left" active />
          </IconButton>
          <IconButton
            round
            label={t('Search')}
            shortcut={shortcutLabel('K')}
            onClick={() => openPalette()}
            className={cn(isClaude && 'size-8 rounded-lg border border-line bg-surface text-ink-secondary hover:bg-surface-hover')}
          >
            <Search />
          </IconButton>
          <IconButton
            round
            label={t('New bot')}
            shortcut={shortcutLabel('N')}
            onClick={onAddBot}
            className={cn(isClaude && 'size-8 rounded-lg border border-line bg-surface text-ink-secondary hover:bg-surface-hover')}
          >
            <Plus />
          </IconButton>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-2 pb-2">
        <WorkspaceNavButton />
        <ProjectsNavButton />
        <LiveRunsNavButton />
        <BotList />
        <PeerList />
        <RoomDndNotice />
      </div>

      <footer className={cn('no-drag flex shrink-0 items-center justify-between gap-1.5 border-t px-2.5 py-2', isClaude ? 'border-line' : 'border-ink/[0.06]')}>
        <button
          type="button"
          onClick={() => setSettingsOpen(!settingsOpen, settingsOpen ? undefined : defaultSettingsTab)}
          className={cn(
            'press flex h-9 min-w-0 flex-1 items-center gap-2 px-2 text-left transition-colors',
            isClaude ? 'rounded-lg' : 'rounded-full',
            settingsOpen ? 'bg-active text-ink' : 'hover:bg-hover text-ink'
          )}
        >
          <BrandMark />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-tight text-ink">
            {tr("Settings & accounts")}
          </span>
          <Settings className="size-4 shrink-0 text-ink-secondary" aria-hidden />
        </button>
        <IconButton
          round
          label={tr("Mobile sync")}
          onClick={() => setSettingsOpen(true, 'mobile-sync')}
          className={cn(isClaude && 'size-8 rounded-lg border border-line bg-surface text-ink-secondary hover:bg-surface-hover')}
        >
          <ArkMobileLinkSvg />
        </IconButton>
        <IconButton
          round
          label={tr("Peer sync")}
          onClick={() => setSettingsOpen(true, 'peer-sync')}
          className={cn(isClaude && 'size-8 rounded-lg border border-line bg-surface text-ink-secondary hover:bg-surface-hover')}
        >
          <span className="text-[11px] font-semibold">P</span>
        </IconButton>
        <span className="relative shrink-0">
          <IconButton
            round
            active={onboardingOpen}
            label={tr("Open onboarding guide")}
            onClick={() => setOnboardingOpen(true)}
            className={cn(isClaude && 'size-8 rounded-lg border border-line bg-surface text-ink-secondary hover:bg-surface-hover')}
          >
            <ArkPromptSparkSvg />
          </IconButton>
          {unseenGuide && (
            <span
              aria-hidden
              className="pointer-events-none absolute top-0.5 right-0.5 size-2 rounded-full bg-accent-600 ring-2 ring-surface"
            />
          )}
        </span>
      </footer>
    </div>
  )
}
