import { isIP } from "node:net";
import type { ApiScanFinding } from "@ocw/contracts";
import { isRefusedName, normalizeHost, parseHostPort } from "@ocw/egress-policy";
import type { Env } from "../../config/env";
import {
  EgressRefusedError,
  type EgressResolver,
  egressFor,
  platformHostsFromEnv,
  resolveEgressAddress,
} from "../../lib/egress";
import { checkMcpUrl, isMemberProposableUrl } from "../mcp";

/** Static checks are safe inside a write transaction. No addresses or hostnames in persisted findings. */
export function apiHostFindings(baseUrl: string, { env }: { env: Env }): ApiScanFinding[] {
  const blocked = new Set<ApiScanFinding["code"]>();
  const url = URL.parse(baseUrl);
  if (!url) return [{ code: "host_refused", severity: "block", count: 1 }];
  const host = normalizeHost(url.hostname);
  const production = env.NODE_ENV === "production";
  const testHosts = env.OCW_EGRESS_TEST_HOSTS;
  const test = !production && testHosts.has(host);
  if (
    platformHostsFromEnv(env).some((entry) => (parseHostPort(entry)?.host ?? normalizeHost(entry)) === host)
  )
    blocked.add("host_platform");
  if (isIP(host)) blocked.add("host_ip_literal");
  if (url.username || url.password) blocked.add("host_userinfo");
  if (url.search || url.hash) blocked.add("host_query");
  if (!test) {
    if (url.protocol !== "https:") blocked.add("host_scheme");
    if (url.port && url.port !== "443") blocked.add("host_port");
  }
  if (
    !checkMcpUrl(baseUrl).ok ||
    !isMemberProposableUrl(baseUrl, { production, testHosts }).ok ||
    (!test && (isRefusedName(host) || host.endsWith(".corp") || !host.includes(".")))
  )
    blocked.add("host_refused");
  return [...blocked].map((code) => ({ code, severity: "block", count: 1 }));
}

/** Call before acquiring any transaction locks. The egress resolver classifies every address before pinning. */
export async function apiHostResolves(
  { env }: { env: Env },
  host: string,
  resolver: EgressResolver = egressFor(env),
): Promise<"host_private_dns" | "host_unresolved" | null> {
  try {
    const pin = await resolveEgressAddress(resolver, host, { port: 443, privateAllow: [] });
    if (pin.testHost && env.NODE_ENV === "production") return "host_private_dns";
    return null;
  } catch (error) {
    if (
      error instanceof EgressRefusedError &&
      (error.code === "private_address" || error.code === "platform_host")
    )
      return "host_private_dns";
    return "host_unresolved";
  }
}
