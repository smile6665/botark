import { describe, expect, it } from 'vitest'
import {
  PLATFORM_SETTINGS_ENTRIES,
  isBotConnectionsTab,
  isPlatformSettingsTab,
  platformSettingsEntryForTab
} from './settingsTabs'

describe('settings tab routing', () => {
  it('maps every platform account tab into the Bot Connections sub-page', () => {
    expect(PLATFORM_SETTINGS_ENTRIES).toHaveLength(15)
    for (const entry of PLATFORM_SETTINGS_ENTRIES) {
      expect(isPlatformSettingsTab(entry.tab)).toBe(true)
      expect(isBotConnectionsTab(entry.tab)).toBe(true)
      expect(platformSettingsEntryForTab(entry.tab)?.id).toBe(entry.id)
    }
    expect(isBotConnectionsTab('bot-connections')).toBe(true)
  })

  it('keeps unrelated settings tabs outside Bot Connections', () => {
    expect(isBotConnectionsTab('overview')).toBe(false)
    expect(isBotConnectionsTab('general')).toBe(false)
    expect(isBotConnectionsTab('dispatch-mcp')).toBe(false)
    expect(isBotConnectionsTab('peer-sync')).toBe(false)
    expect(isBotConnectionsTab('mobile-sync')).toBe(false)
    expect(isPlatformSettingsTab('bot-connections')).toBe(false)
    expect(platformSettingsEntryForTab('bot-connections')).toBeUndefined()
  })
})
