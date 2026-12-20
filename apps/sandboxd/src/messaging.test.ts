import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { brokerGrant, verifyAnswer } from "@ocw/contracts/messaging-wire";
import { expect, it } from "vitest";
import { createMessagingBroker, registerMessagingBroker } from "./messaging";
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
