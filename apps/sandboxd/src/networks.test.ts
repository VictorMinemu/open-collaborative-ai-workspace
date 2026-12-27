import { describe, expect, it } from "vitest";
import type { DockerResponse } from "./docker.ts";
import { createBotNetwork, SUBNET_COUNT, subnetAt } from "./networks.ts";

const EXHAUSTED = { message: "all predefined address pools have been fully subnetted" };
const OVERLAP = { message: "invalid pool request: Pool overlaps with other one on this address space" };

type Spec = { Name: string; IPAM?: { Config: Array<{ Subnet: string }> } };

/** Docker with `free` networks left in its own pools, answering as Engine 29 does. */
function engine(free: number) {
  const taken = new Map<string, string>();
  const calls: Spec[] = [];
  const call = async (_method: "POST", _path: string, body: unknown): Promise<DockerResponse> => {
    const spec = body as Spec;
    calls.push(spec);
    const subnet = spec.IPAM?.Config[0]?.Subnet;
    if (!subnet) return free-- > 0 ? { status: 201, body: {} } : { status: 400, body: EXHAUSTED };
    if (taken.has(subnet)) return { status: 403, body: OVERLAP };
    taken.set(subnet, spec.Name);
    return { status: 201, body: {} };
  };
  return { call, calls, taken };
}

describe("bot networks past Docker's own address pools (ADR-0136)", () => {
  it("leaves the address to Docker while it has any", async () => {
    const docker = engine(1);
    const spec = { Name: "a", Internal: true };
    expect((await createBotNetwork(docker.call, spec)).status).toBe(201);
    expect(docker.calls).toEqual([spec]);
  });

  it("gives every bot of a company of 1,000 its shell's and its browser's network", async () => {
    const docker = engine(29);
    for (let i = 0; i < 2_000; i++) {
      const made = await createBotNetwork(docker.call, { Name: `ocw-net-${i}`, Internal: true });
      expect(made.status).toBe(201);
    }
    expect(docker.taken.size).toBe(2_000 - 29);
  });

  it("keeps the rest of the spec, so the network stays internal and labelled", async () => {
    const docker = engine(0);
    await createBotNetwork(docker.call, { Name: "a", Internal: true, Labels: { x: "1" } });
    expect(docker.calls.at(-1)).toMatchObject({ Name: "a", Internal: true, Labels: { x: "1" } });
  });

  it("returns any other refusal as it came", async () => {
    const calls: unknown[] = [];
    const answer = { status: 409, body: { message: "network with name a already exists" } };
    const call = async (_m: "POST", _p: string, body: unknown) => {
      calls.push(body);
      return answer;
    };
    expect(await createBotNetwork(call, { Name: "a" })).toBe(answer);
    expect(calls).toHaveLength(1);
  });

  it("stops after a bounded number of tries", async () => {
    let calls = 0;
    const call = async (_m: "POST", _p: string, body: unknown) => {
      calls++;
      return (body as Spec).IPAM ? { status: 403, body: OVERLAP } : { status: 400, body: EXHAUSTED };
    };
    expect((await createBotNetwork(call, { Name: "a" })).status).toBe(403);
    expect(calls).toBeLessThanOrEqual(65);
  });

  it("uses only the benchmarking range, which is never anybody's network nor an allowed destination", () => {
    expect(subnetAt(0)).toBe("198.18.0.0/28");
    expect(subnetAt(17)).toBe("198.18.1.16/28");
    expect(subnetAt(SUBNET_COUNT - 1)).toBe("198.19.255.240/28");
    expect(subnetAt(SUBNET_COUNT)).toBe(subnetAt(0));
  });
});
