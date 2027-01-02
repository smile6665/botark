import type { PlatformDescriptor, PlatformId } from './types'

/**
 * Catalog of platforms shown in the UI. Only "available" platforms with a
 * registered adapter can be used to create bots; the rest render as
 * "coming soon".
 */
export const PLATFORMS: readonly PlatformDescriptor[] = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    description: 'Google 云端智能体 · 模型切换、流式对话与云端沙盒',
    availability: 'available',
    monogram: 'Ag',
    homeUrl: 'https://antigravity.google.com',
    loginUrl: 'https://antigravity.google.com'
  },
  {
    id: 'meta-muse',
    name: 'Meta Muse',
    description: 'Meta 个人智能体 · 对话、连接器与安全审批',
    availability: 'available',
    monogram: 'M',
    homeUrl: 'https://muse.ai'
  },
  {
    id: 'grok',
    name: 'Grok Bot',
    description: 'xAI 自主智能体 · 多 Agent 同步、定时任务与云沙盒',
    availability: 'available',
    monogram: 'G',
    homeUrl: 'https://x.ai/bot',
    loginUrl: 'https://authenticator.cursor.sh'
  },
  {
    id: 'dot',
    name: 'Dot',
    description: 'OpenAI 个人 AI · 长期记忆、Orbit 角色与页面库',
    availability: 'available',
    monogram: 'Do',
    homeUrl: 'https://chatgpt.com/dots',
    loginUrl: 'https://chatgpt.com/dots'
  },
  {
    id: 'hark',
    name: 'Hark',
    description: '个人 AI 助手 · Google 登录、实时对话与云端浏览器',
    availability: 'available',
    monogram: 'H',
    homeUrl: 'https://app.hark.com',
    loginUrl: 'https://app.hark.com/login'
  },
  {
    id: 'gemini',
    name: 'Google Gemini (API Key)',
    description: 'Google Gemini API Key · 多模态流式对话、搜索引用与本地会话历史',
    availability: 'available',
    monogram: 'Ge',
    homeUrl: 'https://gemini.google.com/app',
    loginUrl: 'https://aistudio.google.com/apikey'
  },
  {
    id: 'qwen',
    name: 'Qwen (API Key)',
    description: 'Alibaba DashScope 千问 API Key · 流式对话与本地会话历史',
    availability: 'available',
    monogram: 'Qw',
    homeUrl: 'https://dashscope.console.aliyun.com',
    loginUrl: 'https://dashscope.console.aliyun.com/apiKey'
  },
  {
    id: 'doubao',
    name: 'Doubao (API Key)',
    description: '火山方舟豆包 API Key · 流式对话与本地会话历史',
    availability: 'available',
    monogram: 'Db',
    homeUrl: 'https://ark.volcengine.com',
    loginUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey'
  },
  {
    id: 'gemini-web',
    name: 'Gemini Web (网页版)',
    description: 'Gemini 网页版 · Google 账号登录、Gems 自定义应用、关联服务与云端会话',
    availability: 'available',
    monogram: 'Gw',
    homeUrl: 'https://gemini.google.com/app',
    loginUrl: 'https://gemini.google.com/app'
  },
  {
    id: 'hermes',
    name: 'Hermes',
    description: 'Nous 开源智能体 · 直连本机或远程网关，支持流式与审批',
    availability: 'available',
    monogram: 'He',
    homeUrl: 'http://127.0.0.1:8642'
  },
  {
    id: 'cue',
    name: 'Cue',
    description: 'Manus 个人智能体 · 多账号隔离、Agent 协同与云端沙盒',
    availability: 'available',
    monogram: 'Cu',
    homeUrl: 'https://cue.im/',
    loginUrl: 'https://cue.im/login'
  },
  {
    id: 'ds-bot',
    name: 'DS Bot',
    description: 'DeepSeek Harness 开源智能体团队 · 多 Bot / 群聊同步、流式对话、审批与记忆',
    availability: 'available',
    monogram: 'DS',
    homeUrl: 'http://127.0.0.1:8797/mcp'
  },
  {
    id: 'today',
    name: 'Today',
    description: 'Today 个人智能体 · 主动式个人助理（today.ai）',
    availability: 'available',
    monogram: 'Td',
    homeUrl: 'https://today.ai'
  },
  {
    id: 'fo',
    name: 'Fo',
    description: 'Fo by Wajo · calls, email and errands via the official MCP server',
    availability: 'available',
    monogram: 'Fo',
    homeUrl: 'https://wajo.ai',
    loginUrl: 'https://wajo.ai'
  },
  {
    id: 'orca',
    name: 'Orca',
    description: 'Orca bots via the local orca CLI · chat with bots on this or a paired host',
    availability: 'available',
    monogram: 'Or',
    homeUrl: 'https://orca.dev/docs/bots'
  }
]

export function getPlatform(id: PlatformId): PlatformDescriptor {
  const platform = PLATFORMS.find((p) => p.id === id)
  if (!platform) throw new Error(`Unknown platform: ${id}`)
  return platform
}
