import { lookup as dnsLookup } from "node:dns/promises";
import { type CloneUrlRefusal, checkCloneUrlShape } from "@ocw/contracts";
import { decideAddress, decideHost, type EgressHostPolicy } from "@ocw/egress-policy";

/**
 * 07.22-12 (D-06, D-08, D-18, Pitfall 4; T-07.22-12-01): whether a member may copy a new project from a Git URL. The API's
 * check before any command reaches a device, which may sit inside a private network:
 *
 * 1. the shape (`checkCloneUrlShape`, the same check the web and the device run): https only, no credentials, no query
 *    or fragment, at least `owner/repo`;
 * 2. the host against the organization's allowed Git sites with the shared egress rule (`decideHost`, allowlist mode, no
 *    private hosts): local, metadata and platform names are refused before the list is read; the port must be 443;
 * 3. ONE resolution of the host, and `decideAddress` on EVERY answer: a single private, loopback, link-local, metadata,
 *    CGNAT or mapped address refuses the whole URL (a name that also answers a public address is still refused).
 *
 * The device runs the same checks again on its own resolution and pins git to the address it validated (07.22-13), so a
 * name re-pointed between the two checks never reaches a private address. Only the host leaves this function.
 */

export type CloneUrlCode = "clone_url_invalid" | "clone_host_not_allowed" | "clone_address_refused";

export type CloneUrlCheck =
  | { ok: true; host: string; port: number; ownerRepo: string }
  | { ok: false; code: "clone_url_invalid"; reason: CloneUrlRefusal }
  | { ok: false; code: "clone_host_not_allowed" | "clone_address_refused" };

/** The resolver: `dns.promises.lookup` with `{ all: true }` in production; tests inject their own answers. */
export type CloneLookup = (
  host: string,
  options: { all: true; verbatim: true },
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export const defaultCloneLookup: CloneLookup = (host, options) => dnsLookup(host, options);

/** How long one resolution may take before the URL is refused (the request waits on it). */
export const CLONE_LOOKUP_TIMEOUT_MS = 5_000;

/** The only port a Git site is reached on: the list's grammar has no ports. */
const HTTPS_PORT = 443;

const refused = (code: "clone_host_not_allowed" | "clone_address_refused"): CloneUrlCheck => ({
  ok: false,
  code,
});

/** The lookup's answers, or null when it failed, answered nothing or took longer than `timeoutMs`. */
async function resolveAll(
  lookup: CloneLookup,
  host: string,
  timeoutMs: number,
): Promise<ReadonlyArray<{ address: string }> | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref();
  });
  try {
    const answers = await Promise.race([lookup(host, { all: true, verbatim: true }), late]);
    return answers && answers.length > 0 ? answers : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function validateCloneUrl(
  raw: string,
  allowedHosts: readonly string[],
  lookup: CloneLookup,
  opts: { timeoutMs?: number } = {},
): Promise<CloneUrlCheck> {
  const shape = checkCloneUrlShape(raw);
  if (!shape.ok) return { ok: false, code: "clone_url_invalid", reason: shape.reason };
  const { host, port, ownerRepo } = shape;
  if (port !== HTTPS_PORT) return refused("clone_host_not_allowed");

  const policy: EgressHostPolicy = { mode: "allowlist", allowHosts: allowedHosts, privateHosts: [] };
  const byHost = decideHost({ ...policy, host, port });
  if (!byHost.allowed) {
    return refused(
      byHost.reason === "not_allowlisted" || byHost.reason === "port"
        ? "clone_host_not_allowed"
        : "clone_address_refused",
    );
  }

  const answers = await resolveAll(lookup, host, opts.timeoutMs ?? CLONE_LOOKUP_TIMEOUT_MS);
  if (!answers) return refused("clone_address_refused");
  for (const { address } of answers) {
    if (!decideAddress({ ...policy, host, port, address }).allowed) return refused("clone_address_refused");
  }
  return { ok: true, host, port, ownerRepo };
}
