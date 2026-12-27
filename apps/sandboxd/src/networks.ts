import { createHash } from "node:crypto";
import type { DockerResponse } from "./docker.ts";

/**
 * ADR-0136: every bot has a network for its shell and another for its browser, and keeps them until it is deleted.
 * Docker's default address pools hold about 30 networks, so some 14 bots used them up and no other one could start.
 * Past that, sandboxd names the subnet itself: a /28 (one container, the egress proxy and the gateway) of
 * 198.18.0.0/15, the range reserved for benchmarking (RFC 2544), which `@ocw/egress-policy` already refuses.
 */
export const SUBNET_COUNT = 8_192;
const TRIES = 64;

export function subnetAt(index: number): string {
  const offset = (index % SUBNET_COUNT) * 16;
  return `198.${18 + (offset >> 16)}.${(offset >> 8) & 255}.${offset & 255}/28`;
}

const refusedFor = (res: DockerResponse, reason: RegExp) =>
  res.status >= 400 && reason.test(String((res.body as { message?: unknown } | null)?.message ?? ""));

/** Engine 29's words, then the ones of Engine 26 and 27. */
const EXHAUSTED = /address pools have been fully subnetted|non-overlapping IPv4 address pool/i;
const OVERLAPS = /pool overlaps/i;

/**
 * `POST /networks/create`, on a subnet of ours only when Docker has none left. Docker itself refuses a taken subnet, so
 * two starts at once never share one: the next is tried, from a place that the network's name gives.
 */
export async function createBotNetwork(
  call: (method: "POST", path: string, body: unknown) => Promise<DockerResponse>,
  spec: { Name: string; [key: string]: unknown },
): Promise<DockerResponse> {
  let res = await call("POST", "/networks/create", spec);
  if (!refusedFor(res, EXHAUSTED)) return res;
  const first = createHash("sha256").update(spec.Name).digest().readUInt32BE(0);
  for (let i = 0; i < TRIES; i++) {
    const IPAM = { Driver: "default", Config: [{ Subnet: subnetAt(first + i) }] };
    res = await call("POST", "/networks/create", { ...spec, IPAM });
    if (!refusedFor(res, OVERLAPS)) return res;
  }
  return res;
}
