/** How long a local gateway gets to answer a probe. */
const PROBE_TIMEOUT_MS = 1_500;

/**
 * Bumped when the gateway's wire behaviour changes in a way an older,
 * un-reloaded VS Code window on the preferred port would break — so a newly
 * reloaded window uses its own port and re-points agent configs there instead
 * of deferring to the stale window.
 */
export const GATEWAY_GENERATION = 2;
export const GATEWAY_GENERATION_HEADER = 'x-maestro-generation';

/**
 * True when an up-to-date Maestro gateway that accepts `apiKey` answers at
 * `baseUrl` — not another local proxy, a dead port, or an un-reloaded window
 * still running an older build.
 */
export async function isLiveGateway(baseUrl: string, apiKey: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      return false;
    }
    const generation = Number.parseInt(response.headers.get(GATEWAY_GENERATION_HEADER) ?? '0', 10);
    return Number.isFinite(generation) && generation >= GATEWAY_GENERATION;
  } catch {
    return false;
  }
}
