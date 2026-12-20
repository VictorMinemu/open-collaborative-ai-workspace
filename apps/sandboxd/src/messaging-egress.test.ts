import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { expect, it, vi } from "vitest";
import { ephemeralCertificate, listenLocal } from "../../../infra/messaging/tls-fixture";
import { allowMessagingConnect, createEgressProxy, parseEgressPolicy } from "./egress/proxy.ts";
import { compileEgressPolicy } from "./egress-attach";

const orgId = randomUUID(),
  agentId = randomUUID();
const active = () => ({
  address: "127.0.0.1",
  kind: "messaging" as const,
  orgId,
  agentId,
  mode: "allowlist" as const,
  allowHosts: [],
  privateHosts: [],
  epoch: 2,
  until: Date.now() + 80000,
});
const policy = (entry: unknown) =>
  parseEgressPolicy({ networks: [entry], botNetworks: ["172.22.0.0/24"], ownAddresses: ["172.22.0.2"] });
it("a messaging grant is explicit and cannot borrow a bot's hosts or survive a restart", () => {
  const e = active();
  const entries = [{ network: "isolated", address: e.address, kind: e.kind, target: { orgId, agentId } }];
  const input = { entries, policies: new Map(), botSubnets: ["172.22.0.0/24"], ownAddresses: ["172.22.0.2"] };
  expect(compileEgressPolicy(input)?.networks).toHaveLength(0);
  const grant = compileEgressPolicy({
    ...input,
    entries: entries.map((v) => ({ ...v, epoch: e.epoch, until: e.until })),
  });
  expect(grant?.networks[0]).toEqual(e);
  for (const change of [
    { mode: "public" },
    { privateHosts: ["example.org:443"] },
    { allowHosts: ["*"] },
    { epoch: 0 },
    { kind: "sbx" },
  ]) {
    expect(() => policy({ ...e, ...change })).toThrow();
  }
  expect(allowMessagingConnect(e, "web.whatsapp.com", 443, e.until)).toBe(false);
  expect(allowMessagingConnect(e, "mmg.whatsapp.net", 443)).toBe(true);
  for (const host of [
    "whatsapp.com",
    "other.whatsapp.net",
    "web.whatsapp.com.example",
    "127.0.0.1",
    "sandboxd",
    "169.254.169.254",
  ])
    expect(allowMessagingConnect(e, host, 443)).toBe(false);
});
it("pins the one public answer, establishes a real TLS tunnel and rejects every non-CONNECT path", async () => {
  const tlsKeys = ephemeralCertificate(),
    peer = tls.createServer(tlsKeys, (s) => s.end("ok"));
  const local = await listenLocal(peer);
  let now = active();
  let addresses = ["93.184.216.34"];
  const dial = vi.fn((_ip: string, _port: number) => net.connect(local, "127.0.0.1"));
  const lookup = vi.fn(async () => addresses.map((address) => ({ address, family: 4 as const })));
  const log = vi.fn();
  const proxy = createEgressProxy({
    policies: () => policy(now),
    localNetworks: () => ({ addresses: [], subnets: [] }),
    lookup,
    connect: dial,
    log,
  });
  const port = await listenLocal(proxy);
  function test(host: string, method = "CONNECT") {
    return new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        method,
        path: method === "CONNECT" ? host : `http://${host}/`,
        agent: false,
      });
      req.on("error", reject);
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("connect", (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          resolve(res.statusCode ?? 0);
          return;
        }
        const client = tls.connect({ socket, servername: host.split(":")[0], ca: tlsKeys.cert });
        client.on("error", reject);
        client.on("data", (b) => {
          if (client.authorized && b.toString() === "ok") resolve(200);
          else reject(new Error("TLS refused"));
          client.destroy();
        });
      });
      req.end();
    });
  }
  try {
    expect(await test("web.whatsapp.com:443")).toBe(200);
    expect(await test("mmg.whatsapp.net:443")).toBe(200);
    expect(dial).toHaveBeenCalledWith("93.184.216.34", 443);
    for (const invalid of [
      "web.whatsapp.com:8443",
      "example.org:443",
      "172.22.0.4:443",
      "sandboxd:8090",
      "web.whatsapp.com:80",
    ])
      expect(await test(invalid)).toBe(403);
    expect(await test("web.whatsapp.com:443", "GET")).toBe(403);
    expect(lookup).toHaveBeenCalledTimes(2);
    for (const answer of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "172.22.0.4"]) {
      addresses = ["93.184.216.34", answer];
      expect(await test("web.whatsapp.com:443")).toBe(403);
    }
    now = { ...now, until: Date.now() - 1 };
    addresses = ["93.184.216.34"];
    expect(await test("web.whatsapp.com:443")).toBe(403);
    expect(dial).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
  } finally {
    proxy.close();
    peer.close();
  }
});
