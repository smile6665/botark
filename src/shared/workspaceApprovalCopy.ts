/**
 * English + Simplified Chinese source copy for room workspace auto-approval
 * rules. Main (`nativeDisplayCopy`) and renderer (`desktopPair`) both read
 * from here, and `workspaceApprovalI18n.test.ts` checks every key across all
 * six locales.
 */
export const WORKSPACE_APPROVAL_ZH: Readonly<Record<string, string>> = {
  'Always allow reading this file': '总是允许读取此文件',
  'Always allow listing this folder': '总是允许列出此目录',
  'Always allow this exact search': '总是允许此精确搜索',
  'Set rule for this directory…': '为此目录设置规则…',
  'Allow automatic writes in this folder?': '允许在此目录自动写入文件？',
  'Folder: {0}\nWorkspace: {1}\n\nBots in this room will be able to create and modify files (write / patch) in this folder and its subfolders without asking each time. This never covers paths outside the workspace, shell tools, or credential tools, and symlinks cannot escape the folder.':
    '目录：{0}\n工作区：{1}\n\n此协作群中的智能体将可以在该目录及其子目录中创建和修改文件（write / patch），不再逐次询问。此授权不包含工作区外的路径、命令执行工具或凭据工具，符号链接也无法越出该目录。',
  'Allow automatic writes': '允许自动写入',
  'Set auto-approval rule': '设置自动审批规则',
  'Choose which folder and operations this room may use without asking each time.':
    '选择此协作群可以免逐次确认的目录与操作类型。',
  'Requested: {0} {1}': '本次请求：{0} {1}',
  'Folder (relative to workspace)': '目录（相对于工作区）',
  'Use "." for the whole workspace. Symlinks can never escape this folder.':
    '使用 "." 表示整个工作区。符号链接无法越出该目录。',
  'Whole workspace': '整个工作区',
  'Allowed operations': '允许的操作',
  'Read-only (read / list / search)': '只读（read / list / search）',
  'Write access (write / patch)': '写入（write / patch）',
  'Separate opt-in: bots in this room could create and modify files here without asking. Never covers paths outside the workspace, shell tools, or credential tools.':
    '需单独明确开启：此协作群中的智能体可在此处创建和修改文件而不再逐次询问。不包含工作区外的路径、命令执行工具或凭据工具。',
  Duration: '生效时长',
  'This session only': '仅本次会话',
  Remember: '记住规则',
  'Session rules stay in memory and are never written to disk.': '会话规则仅保存在内存中，不会写入磁盘。',
  'Remembered rules are stored on this computer until revoked or the workspace changes.':
    '记住的规则保存在本机，直到撤销或工作区变更。',
  'Save rule': '保存规则',
  'Select at least one operation': '请至少选择一种操作',
  'Auto-approval rules': '自动审批规则',
  'Rules apply only to this room and the currently bound workspace. Changing or unbinding the workspace clears them.':
    '规则仅对当前协作群和当前绑定的工作区生效。更换或解绑工作区后旧规则立即失效。',
  'New rule': '新建规则',
  'No auto-approval rules. Every file operation asks each time.': '暂无自动审批规则，每次文件操作都会询问。',
  Read: '读取',
  Write: '写入',
  Session: '本次会话',
  Remembered: '已记住',
  Revoke: '撤销',
  'Revoke rule for {0}': '撤销 {0} 的规则',
  'Rule saved': '规则已保存',
  'Rule revoked': '规则已撤销',
  'Recent auto-approved activity': '最近自动放行的操作',
  '{0} {1} · rule {2}': '{0} {1} · 规则 {2}'
}

export const WORKSPACE_APPROVAL_STRINGS: readonly string[] = Object.keys(WORKSPACE_APPROVAL_ZH)

export function workspaceApprovalCopy(en: string): { zh: string; en: string } {
  return { zh: WORKSPACE_APPROVAL_ZH[en] ?? en, en }
}
