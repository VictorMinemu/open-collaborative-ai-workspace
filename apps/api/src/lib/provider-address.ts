import type { Env } from "../config/env";

/**
 * A credential belongs to the server it was given for (ADR-0195): a Claude account of the pool to Anthropic, an API key
 * to the address it was entered with.
 */

/** The fixed Anthropic host (D-01). Tests replace it only through `OCW_MODEL_PROXY_ANTHROPIC_BASE_URL` (refused in production). */
export const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

/** Where the accounts of the Claude pool are used, whatever address the organization's own key has. */
export function anthropicUpstream(env: Pick<Env, "OCW_MODEL_PROXY_ANTHROPIC_BASE_URL">): string {
  return (env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL ?? ANTHROPIC_UPSTREAM).replace(/\/+$/u, "");
}

/** The same scheme, host and port; the path is not compared. An address that does not parse is nobody's. */
export function sameServer(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  const [x, y] = [new URL(a), new URL(b)];
  return x.protocol === y.protocol && x.host === y.host;
}
