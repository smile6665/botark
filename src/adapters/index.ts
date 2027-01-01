import { createMetaMuseMockAdapter } from "./meta-muse/mock"
import { createMuseAdapter } from "./meta-muse/adapter"
import { createGrokBotAdapter } from "./grokbot/GrokBotAdapter"
import { createHarkAdapter } from "./hark/HarkAdapter"
import { createDotAdapter } from "./dot/DotAdapter"
import { GeminiAdapter } from "./gemini/adapter"
import { QwenAdapter } from "./qwen/adapter"
import { DoubaoAdapter } from "./doubao/adapter"
import { createGeminiWebAdapter } from "./gemini-web/GeminiWebAdapter"
import { createHermesAdapter } from "./hermes/HermesAdapter"
import { createAntigravityAdapter } from "./antigravity/AntigravityAdapter"
import { createCueAdapter } from "./cue/CueAdapter"
import { createDsBotAdapter } from "./dsbot/DsBotAdapter"
import { createOrcaAdapter } from "./orca/OrcaAdapter"
import { createTodayAdapter } from "./today/TodayAdapter"
import { createFoAdapter } from "./fo/FoAdapter"
import { adapterRegistry, type AdapterRegistry } from "./registry"

export { adapterRegistry, AdapterRegistry } from "./registry"
export { PLATFORMS, getPlatform } from "./platforms"
export * from "./types"

function useMockMuse(): boolean {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    return env?.["BOTHUB_USE_MOCK_MUSE"] === "1"
  } catch {
    return false
  }
}

/**
 * Register the adapters that ship with the app. Idempotent so it is safe
 * under React StrictMode and hot reloads.
 *
 * Default: real Muse adapter (Electron WebContentsView + sendRequest/DOM).
 * Set BOTHUB_USE_MOCK_MUSE=1 for the in-memory mock (also handy for pure web).
 * Grok Bot uses ConnectRPC against api2.cursor.sh once an accessToken is set.
 */
export function registerBuiltInAdapters(registry: AdapterRegistry = adapterRegistry): void {
  if (!registry.has("meta-muse")) {
    if (useMockMuse()) registry.register(createMetaMuseMockAdapter())
    else registry.register(createMuseAdapter())
  }
  if (!registry.has("grok")) registry.register(createGrokBotAdapter())
  if (!registry.has("hark")) registry.register(createHarkAdapter())
  if (!registry.has("dot")) registry.register(createDotAdapter())
  if (!registry.has("gemini")) registry.register(new GeminiAdapter())
  if (!registry.has("qwen")) registry.register(new QwenAdapter())
  if (!registry.has("doubao")) registry.register(new DoubaoAdapter())
  if (!registry.has("gemini-web")) registry.register(createGeminiWebAdapter())
  if (!registry.has("hermes")) registry.register(createHermesAdapter())
  if (!registry.has("antigravity")) registry.register(createAntigravityAdapter())
  if (!registry.has("cue")) registry.register(createCueAdapter())
  if (!registry.has("ds-bot")) registry.register(createDsBotAdapter())
  if (!registry.has("orca")) registry.register(createOrcaAdapter())
  if (!registry.has("today")) registry.register(createTodayAdapter())
  if (!registry.has("fo")) registry.register(createFoAdapter())
}
