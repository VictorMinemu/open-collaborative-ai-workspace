import type { CellOAuthHealth } from "./agent-channel-protocol.js";
import type { EventStreamLogger } from "./event-stream.js";
import type { PluginRuntimeLike } from "./openclaw-port.js";

/**
 * 07.13.1.1.1 (D-05, D-06, D-08): the health of the ChatGPT pool profiles OpenClaw holds in the shared `main` auth
 * store, and OpenClaw's own forced refresh of one of them. Ids, states, codes and stored expiries only: a token never
 * leaves this module.
 */

/** ChatGPT sign-ins live in OpenClaw's `openai` store provider (`openai:pool-<accountId>` or `openai:<email>`). */
export const CHATGPT_PROFILE_PREFIX = "openai:";
const PROFILE_ID_MAX = 120;

/** One profile as the store holds it now: its stored expiry (ISO) and whether it can be used. Never a token. */
export type OAuthProfileState = { profileId: string; expiresAt: string | null; usable: boolean };

/** What the keep-alive and the bridge need from OpenClaw. Real: `createOpenClawOAuthHealth`. Tests: fakes. */
export interface OAuthHealthDriver {
  /** The ChatGPT OAuth profiles in the shared store, read-only. */
  profiles(): Promise<OAuthProfileState[]>;
  /** OpenClaw's own forced refresh of one profile; the access token it returns is dropped at once. */
  refresh(profileId: string, signal: AbortSignal): Promise<CellOAuthHealth>;
  /** Clears that profile's auth cooldown / disable window; false when there was nothing to clear. */
  clearAuthCooldown(profileId: string): Promise<boolean>;
  /** Profile ids of `provider` with an `auth` / `auth_permanent` failure at or after `sinceMs`. */
  authFailuresSince(provider: string, sinceMs: number): Promise<string[]>;
}

/** Pure: an id the cell may refresh as a ChatGPT pool profile (`openai:` prefix, at most 120 characters). */
export function isChatgptProfileId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > CHATGPT_PROFILE_PREFIX.length &&
    id.length <= PROFILE_ID_MAX &&
    id.startsWith(CHATGPT_PROFILE_PREFIX)
  );
}

export function createOpenClawOAuthHealth(_opts: {
  runtime: PluginRuntimeLike;
  log?: EventStreamLogger;
}): OAuthHealthDriver {
  // Placeholder until the real driver lands: every refresh is a transient unknown, so nothing is ever flipped.
  return {
    async profiles() {
      return [];
    },
    async refresh(profileId) {
      return { profileId, state: "transient", expiresAt: null, code: "unknown" };
    },
    async clearAuthCooldown() {
      return false;
    },
    async authFailuresSince() {
      return [];
    },
  };
}
