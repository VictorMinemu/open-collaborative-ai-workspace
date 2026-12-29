import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { brokerGrant, verifyAnswer } from "@ocw/contracts/messaging-wire";
import { expect, it, vi } from "vitest";
import { createMessagingBroker, registerMessagingBroker } from "./messaging";
import { SUBNET_COUNT, subnetAt } from "./networks";
import { brokerFixture, scope, secret } from "./testing/messaging";

it("starts two isolated, unprivileged processes, attaches before start, refuses concurrent writers and arbitrary configuration", async () => {
  const f = brokerFixture(),
    b = createMessagingBroker(f.config);
  const a = scope(),
    c = scope(),
    signed = brokerGrant(secret, "open", a, Date.now() + 60000);
  try {
    for (const extra of [
      { Cmd: ["id"] },
      { Env: [] },
      { Mounts: [] },
      { Labels: {} },
      { image: "alternate" },
      { linkId: c.linkId },
    ]) {
      await expect(b.open({ ...signed, ...extra })).rejects.toThrow();
    }
    const result = await Promise.allSettled([
      b.open(signed),
      b.open(brokerGrant(secret, "open", a, Date.now() + 60000)),
    ]);
    expect(result.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    await b.open(brokerGrant(secret, "open", c, Date.now() + 60000));
    expect(f.nodes.size).toBe(2);
    expect(f.networks.size).toBe(2);
    for (const node of f.nodes.values()) {
      expect(node.User).toBe("10003:10003");
      expect(node.HostConfig).toMatchObject({
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        Runtime: "runc",
        ReadonlyRootfs: true,
        PublishAllPorts: false,
        Privileged: false,
        LogConfig: { Type: "none" },
        Dns: ["127.0.0.1"],
      });
      for (const opt of ["Cmd", "Env", "Binds", "Mounts", "PortBindings"])
        expect(JSON.stringify(node)).not.toContain(`"${opt}"`);
      expect(JSON.stringify(node).includes(secret)).toBe(false);
      expect(JSON.stringify(node).includes(a.writer)).toBe(false);
    }
    expect(f.steps.filter((s) => ["attach", "start"].includes(s))).toEqual([
      "attach",
      "start",
      "attach",
      "start",
    ]);
  } finally {
    await b.close();
  }
  expect(f.nodes.size + f.networks.size).toBe(0);
});
it("starts on every subnet sandboxd can give a worker: Docker's own pools, then ours once they run out (ADR-0136)", async () => {
  for (const [host, ok] of [
    ["10.4.0.2", true],
    ["172.31.0.2", true],
    ["192.168.96.2", true],
    [subnetAt(0).replace("0/28", "2"), true],
    [subnetAt(SUBNET_COUNT - 1).replace("240/28", "242"), true],
    ["198.20.0.2", false],
    ["8.8.8.8", false],
  ] as const) {
    const f = brokerFixture();
    f.config.egress.attach = async () => host;
    const b = createMessagingBroker(f.config);
    const opened = await b.open(brokerGrant(secret, "open", scope(), Date.now() + 60000)).then(
      () => true,
      () => false,
    );
    expect([host, opened, f.nodes.size]).toEqual([host, ok, ok ? 1 : 0]);
    await b.close();
  }
});
it("says which step refused a worker, and nothing else about it", async () => {
  const f = brokerFixture(),
    refused = vi.fn();
  f.config.egress.attach = async () => "8.8.8.8";
  const b = createMessagingBroker({ ...f.config, refused });
  const s = scope();
  await expect(b.open(brokerGrant(secret, "open", s, Date.now() + 60000))).rejects.toThrow();
  expect(refused.mock.calls).toEqual([["address", s.linkId]]);
  await b.close();
});
it("uses the dedicated controller proof and actual private HTTP upgrade and renew routes", async () => {
  const f = brokerFixture(),
    b = createMessagingBroker(f.config);
  const server = http.createServer((req, res) => void b.renewRequest(req, res));
  registerMessagingBroker(server, b);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  function invoke(g: unknown, upgrade = true) {
    return new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: upgrade ? "/messaging/open" : "/messaging/renew",
        headers: {
          "Content-Length": "0",
          "X-OCW-Grant": Buffer.from(JSON.stringify(g)).toString("base64url"),
          ...(upgrade ? { Connection: "Upgrade", Upgrade: "ocw-messaging-v1" } : {}),
        },
      });
      req.on("response", (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      });
      req.on("upgrade", (r, s) => {
        s.on("error", () => s.destroy());
        const answer = JSON.parse(Buffer.from(String(r.headers["x-ocw-answer"]), "base64url").toString());
        const boot = verifyAnswer(secret, signed, answer);
        if (boot.linkId !== a.linkId) reject(new Error("Unexpected broker"));
        resolve(r.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
  }
  const a = scope(),
    signed = brokerGrant(secret, "open", a, Date.now() + 50000);
  try {
    expect(await invoke({ ...signed, proof: "0".repeat(64) })).toBe(403);
    expect(await invoke(signed)).toBe(101);
    expect(await invoke(brokerGrant(secret, "renew", a, Date.now() + 80000), false)).toBe(204);
    expect(
      await invoke(brokerGrant(secret, "renew", { ...a, writer: randomUUID() }, Date.now() + 90000), false),
    ).toBe(403);
  } finally {
    await b.close();
    server.close();
  }
});

/** ADR-0136: Docker's default pools used up, as Engine 29 answers; a subnet of sandboxd's is still free. */
function exhaustPools(f: ReturnType<typeof brokerFixture>) {
  const inner = f.config.docker.request;
  const creates: Array<Record<string, unknown>> = [];
  f.config.docker.request = async (method, path, body, options) => {
    if (method === "POST" && path === "/networks/create") {
      const spec = body as Record<string, unknown> & { IPAM?: { Config: Array<{ Subnet: string }> } };
      creates.push(spec);
      if (!spec.IPAM?.Config[0]?.Subnet)
        return { status: 400, body: { message: "all predefined address pools have been fully subnetted" } };
    }
    return inner(method, path, body, options);
  };
  return creates;
}

it("creates the worker network on a sandboxd /28 subnet once Docker's pools run out, isolated as before", async () => {
  const f = brokerFixture();
  const creates = exhaustPools(f);
  const b = createMessagingBroker(f.config);
  const a = scope();
  try {
    await b.open(brokerGrant(secret, "open", a, Date.now() + 60000));
    expect(f.networks.size).toBe(1);
    expect(f.nodes.size).toBe(1);
    expect(f.steps).toContain("start");
    const net = [...f.networks.values()][0] as unknown as Record<string, unknown>;
    expect(net).toMatchObject({
      Internal: true,
      Driver: "bridge",
      EnableIPv6: false,
      Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
      Labels: {
        "ocw.messaging": "1",
        "ocw.namespace": "unit-msg",
        "ocw.kind": "messaging",
        "ocw.org": a.organizationId,
        "ocw.link": a.linkId,
      },
    });
    const subnet = (net.IPAM as { Config: Array<{ Subnet: string }> }).Config[0]?.Subnet ?? "";
    expect(subnet).toMatch(/^198\.(18|19)\.\d+\.\d+\/28$/);
    expect(creates).toHaveLength(2);
  } finally {
    await b.close();
  }
  expect(f.nodes.size + f.networks.size).toBe(0);
});

it("still refuses a pre-existing network or container name instead of adopting it", async () => {
  for (const kind of ["network", "container"] as const) {
    const f = brokerFixture(),
      b = createMessagingBroker(f.config);
    const a = scope();
    const name = `ocw-unit-msg-wa-${a.linkId}${kind === "network" ? "-net" : ""}`;
    const list = kind === "network" ? f.networks : f.nodes;
    list.set(name, { Id: randomUUID(), Name: kind === "network" ? name : `/${name}`, Labels: {} });
    try {
      await expect(b.open(brokerGrant(secret, "open", a, Date.now() + 60000))).rejects.toThrow(/quarantined/);
      expect(f.steps).not.toContain("start");
    } finally {
      list.delete(name);
      await b.close();
    }
  }
});
