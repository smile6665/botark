import {
  canonicalDispatchTargetId,
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  DISPATCH_OPERATION_CATEGORIES,
  type DispatchAgentTarget,
  type DispatchCategoryPolicies,
  type DispatchOperationCategory,
  type DispatchPolicyMode
} from '@shared/dispatchMcp'

export { DEFAULT_DISPATCH_CATEGORY_POLICIES }

const HARD_DENIED_CATEGORIES: ReadonlySet<DispatchOperationCategory> = new Set(['credentials', 'payment'])

export function isHardDeniedDispatchCategory(category: DispatchOperationCategory): boolean {
  return HARD_DENIED_CATEGORIES.has(category)
}

function sanitizeMode(raw: unknown, fallback: DispatchPolicyMode): DispatchPolicyMode {
  return raw === 'allow' || raw === 'ask' || raw === 'deny' ? raw : fallback
}

export function sanitizeDispatchCategoryPolicies(
  raw: unknown,
  legacyConfirmEachTask?: boolean
): DispatchCategoryPolicies {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
  const out = { ...DEFAULT_DISPATCH_CATEGORY_POLICIES }
  if (!rec && typeof legacyConfirmEachTask === 'boolean') {
    out.send = legacyConfirmEachTask ? 'ask' : 'allow'
  } else if (rec && rec['send'] === undefined && typeof legacyConfirmEachTask === 'boolean') {
    out.send = legacyConfirmEachTask ? 'ask' : 'allow'
  }
  if (rec) {
    for (const category of DISPATCH_OPERATION_CATEGORIES) {
      out[category] = sanitizeMode(rec[category], DEFAULT_DISPATCH_CATEGORY_POLICIES[category])
    }
  }
  for (const category of HARD_DENIED_CATEGORIES) {
    out[category] = 'deny'
  }
  return out
}

export function resolveDispatchCategoryPolicy(
  policies: DispatchCategoryPolicies,
  category: DispatchOperationCategory
): DispatchPolicyMode {
  if (isHardDeniedDispatchCategory(category)) return 'deny'
  return policies[category] ?? DEFAULT_DISPATCH_CATEGORY_POLICIES[category]
}

export function classifyDispatchToolCategory(toolName: string): DispatchOperationCategory {
  const name = toolName.trim().toLowerCase()
  if (name === 'vault_autofill' || name === 'vault_list_entries' || name === 'vault_store_credential') return 'credentials'
  if (
    name === 'list_agents' ||
    name === 'get_task_result' ||
    name === 'get_status' ||
    name === 'list_rooms' ||
    name === 'get_room_messages' ||
    name === 'list_active_runs' ||
    name === 'list_mini_apps'
  ) {
    return 'read'
  }
  if (name === 'stop_run') return 'manage'
  if (name === 'submit_mini_app' || name === 'call_mini_app') return 'tools'
  if (name === 'delegate_task' || /^(?:send|dispatch|message|post)_/.test(name)) return 'send'
  if (/credential|passkey|password|otp|verification|auth_token|bind_card|login/.test(name)) return 'credentials'
  if (/pay|payment|checkout|purchase|transfer|billing|invoice/.test(name)) return 'payment'
  if (/file|upload|download|delete_file|read_file|write_file|filesystem|directory/.test(name)) return 'file'
  if (/^(?:list|get|read|status|search|query)_/.test(name)) return 'read'
  return 'manage'
}

/**
 * A token can never exceed the connector-wide allowlist, and the connector
 * allowlist never widens a narrower per-token scope.
 */
export function effectiveDispatchTargets(
  globalTargets: readonly DispatchAgentTarget[],
  tokenTargets: readonly DispatchAgentTarget[]
): DispatchAgentTarget[] {
  const allowed = new Set(globalTargets.map(canonicalDispatchTargetId))
  const seen = new Set<string>()
  const out: DispatchAgentTarget[] = []
  for (const target of tokenTargets) {
    const key = canonicalDispatchTargetId(target)
    if (!allowed.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push({ ...target })
  }
  return out
}
