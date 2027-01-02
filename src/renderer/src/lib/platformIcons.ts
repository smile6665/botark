import type { PlatformId } from "@adapters/types"
import grokIcon from "@/assets/platforms/grok.png"
import museIcon from "@/assets/platforms/muse.svg"
import harkIcon from "@/assets/platforms/hark.svg"
import dotIcon from "@/assets/platforms/dot.svg"
import geminiIcon from "@/assets/platforms/gemini.svg"
import qwenIcon from "@/assets/platforms/qwen.svg"
import doubaoIcon from "@/assets/platforms/doubao.svg"
import hermesIcon from "@/assets/platforms/hermes.png"
import antigravityIcon from "@/assets/platforms/antigravity.png"
import cueIcon from "@/assets/platforms/cue.svg"
import dsBotIcon from "@/assets/platforms/ds-bot.svg"
import orcaIcon from "@/assets/platforms/orca.svg"
import todayIcon from "@/assets/platforms/today.png"
import foIcon from "@/assets/platforms/fo.svg"

/**
 * Official brand marks, keyed by platform. Muse uses the white app icon from
 * muse.ai/images/landing/brand/muse-app-icon.svg; Grok Bot uses X Corp.'s
 * official App Store app icon; Hermes uses NousResearch/hermes-agent's official
 * emblem; Antigravity uses Google Antigravity's official emblem; Cue uses
 * cue.im's official Cue! app icon; DS Bot uses Fei-Craft/DS-Bot's Apache-2.0 mark;
 * Orca uses stablyai/orca's official app icon (resources/build/icon.png).
 * Fo has no public SVG brand asset on wajo.ai, so fo.svg is a simple
 * redraw of Fo's face mark (two oval eyes and a smile).
 */
const ICONS: Partial<Record<PlatformId, string>> = {
  "meta-muse": museIcon,
  grok: grokIcon,
  hark: harkIcon,
  dot: dotIcon,
  gemini: geminiIcon,
  qwen: qwenIcon,
  doubao: doubaoIcon,
  "gemini-web": geminiIcon,
  hermes: hermesIcon,
  antigravity: antigravityIcon,
  cue: cueIcon,
  "ds-bot": dsBotIcon,
  orca: orcaIcon,
  today: todayIcon,
  fo: foIcon
}

export function platformIcon(id: PlatformId | undefined): string | undefined {
  return id ? ICONS[id] : undefined
}
