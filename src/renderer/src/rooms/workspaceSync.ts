import type { WorkspaceView } from '@shared/workspace'

export const WORKSPACE_SYNC_EVENT = 'botark:workspace-updated'

/** Broadcast a fresh workspace view so any open panel for `scope` re-renders immediately. */
export function publishWorkspaceState(scope: string, state: WorkspaceView): void {
  window.dispatchEvent(new CustomEvent(WORKSPACE_SYNC_EVENT, { detail: { scope, state } }))
}
