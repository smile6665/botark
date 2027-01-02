/**
 * Whether a bot behind a hub scope can reach the project tools itself. The
 * workspace hub registers the probe (a Hermes chat can only when Hermes has
 * been connected to that scope's MCP endpoint). Kept separate so the project
 * store does not import the hub.
 */
let probe: (scope: string) => boolean = () => false

export function setProjectToolReachProbe(next: (scope: string) => boolean): void {
  probe = next
}

export function projectToolsReachable(scope: string): boolean {
  try {
    return probe(scope)
  } catch {
    return false
  }
}
