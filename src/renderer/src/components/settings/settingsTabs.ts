import type { PlatformId } from '@adapters/types'
import type { SettingsTab } from './SettingsView'

export interface PlatformSettingsEntry {
  id: PlatformId
  tab: SettingsTab
  desc: string
}

export const PLATFORM_SETTINGS_ENTRIES = [
  { id: 'meta-muse', tab: 'muse-accounts', desc: 'Noise WSS' },
  { id: 'dot', tab: 'dot-accounts', desc: 'Calpico Room' },
  { id: 'grok', tab: 'grok-accounts', desc: 'Sand PKCE' },
  { id: 'hark', tab: 'hark-accounts', desc: 'Project workspace' },
  { id: 'gemini', tab: 'gemini-accounts', desc: 'Gemini API Key' },
  { id: 'qwen', tab: 'qwen-accounts', desc: 'Qwen API Key' },
  { id: 'doubao', tab: 'doubao-accounts', desc: 'Doubao API Key' },
  { id: 'gemini-web', tab: 'gemini-web-accounts', desc: 'Gemini Web · Gems' },
  { id: 'hermes', tab: 'hermes-accounts', desc: 'Local gateway' },
  { id: 'antigravity', tab: 'antigravity-accounts', desc: 'Google Cloud' },
  { id: 'cue', tab: 'cue-accounts', desc: 'Cue native / API' },
  { id: 'ds-bot', tab: 'ds-bot-accounts', desc: 'DSH open-source team' },
  { id: 'orca', tab: 'orca-accounts', desc: 'Orca CLI bots' },
  { id: 'today', tab: 'today-accounts', desc: 'Today personal agent' },
  { id: 'fo', tab: 'fo-accounts', desc: 'Fo by Wajo · MCP' }
] as const satisfies readonly PlatformSettingsEntry[]

export const PLATFORM_SETTINGS_TABS = PLATFORM_SETTINGS_ENTRIES.map((entry) => entry.tab)

export function isPlatformSettingsTab(tab: SettingsTab): boolean {
  return (PLATFORM_SETTINGS_TABS as readonly SettingsTab[]).includes(tab)
}

export function isBotConnectionsTab(tab: SettingsTab): boolean {
  return tab === 'bot-connections' || isPlatformSettingsTab(tab)
}

export function platformSettingsEntryForTab(tab: SettingsTab): PlatformSettingsEntry | undefined {
  return PLATFORM_SETTINGS_ENTRIES.find((entry) => entry.tab === tab)
}

export function defaultSettingsTabForPlatform(platformId: PlatformId | undefined): SettingsTab {
  return PLATFORM_SETTINGS_ENTRIES.find((entry) => entry.id === platformId)?.tab ?? 'muse-accounts'
}
