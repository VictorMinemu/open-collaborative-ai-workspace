import type { Core } from "../../core";
import { type Egress, egressFor } from "../../lib/egress";

/** MCP allows private egress to an administrator-configured server. A declared API never inherits that exception. */
export function apiOAuthEgress(core: Core): Egress {
  const guarded = egressFor(core.env);
  return {
    fetch: (input, init, policy) =>
      guarded.fetch(input, init, { ...policy, privateAllow: [], requireHttps: true }),
    bound: (policy) => guarded.bound({ ...policy, privateAllow: [], requireHttps: true }),
  };
}
