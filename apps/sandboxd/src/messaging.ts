import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { Id, type MessagingLease } from "@ocw/contracts";
import { answerGrant, type BrokerGrant, sendBootstrap, verifyGrant } from "@ocw/contracts/messaging-wire";
import { z } from "zod";
import type { Docker } from "./docker";
import type { Egress } from "./egress-attach";
import { relayChild } from "./messaging-link";
import { createBotNetwork } from "./networks.ts";
import { type DockerRuntime, NAMESPACE_RE } from "./spec";

export interface MessagingConfig {
  docker: Docker;
  ns: string;
  image: string;
  token: string;
  runtime: () => Promise<DockerRuntime>;
  egress: Pick<Egress, "attach" | "detachNetwork">;
  /** The step a worker could not pass, with its link's id: the API and the member only learn that it did not start. */
  refused?: (step: OpenStep, linkId: string) => void;
}
type OpenStep = "network" | "proxy" | "address" | "create" | "attach" | "start" | "bootstrap";
type Owner = Omit<MessagingLease, "writer">;
type Active = {
  grant: BrokerGrant;
  attach: Duplex;
  proxy: string;
  shutdown?: () => void;
  timer?: NodeJS.Timeout;
};
const fail = () => new Error("Messaging worker unavailable");
const quarantined = () => new Error("Messaging worker quarantined");
const obj = (x: unknown): Record<string, unknown> =>
  x && typeof x === "object" ? (x as Record<string, unknown>) : {};
const labelsSchema = z.object({
  "ocw.messaging": z.literal("1"),
  "ocw.namespace": z.string().regex(NAMESPACE_RE),
  "ocw.kind": z.literal("messaging"),
  "ocw.org": Id,
  "ocw.link": Id,
  "ocw.epoch": z.string().regex(/^[1-9]\d{0,9}$/),
});
function labels(ns: string, o: Owner) {
  return {
    "ocw.messaging": "1",
    "ocw.namespace": ns,
    "ocw.kind": "messaging",
    "ocw.org": o.organizationId,
    "ocw.link": o.linkId,
    "ocw.epoch": String(o.epoch),
  };
}
function owner(ns: string, input: unknown): Owner | null {
  const value = labelsSchema.safeParse(input);
  if (!value.success || value.data["ocw.namespace"] !== ns || obj(input)["ocw.sandbox"]) return null;
  return {
    organizationId: value.data["ocw.org"],
    linkId: value.data["ocw.link"],
    epoch: Number(value.data["ocw.epoch"]),
  };
}
const matches = (a: Owner, b: Owner) =>
  a.organizationId === b.organizationId && a.linkId === b.linkId && a.epoch === b.epoch;
function names(ns: string, o: Owner) {
  const name = `ocw-${ns}-wa-${o.linkId}`;
  return { container: name, network: name + "-net" };
}
function workerSpec(image: string, ns: string, scope: Owner, runtime: DockerRuntime) {
  const memory = 384 * 1024 * 1024;
  return {
    Image: image,
    User: "10003:10003",
    Labels: labels(ns, scope),
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: false,
    Tty: false,
    StopTimeout: 4,
    HostConfig: {
      Runtime: runtime,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      Privileged: false,
      SecurityOpt: ["no-new-privileges:true"],
      Init: true,
      PidsLimit: 64,
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: 750000000,
      Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=8m" },
      NetworkMode: names(ns, scope).network,
      Dns: ["127.0.0.1"],
      PublishAllPorts: false,
      RestartPolicy: { Name: "no" },
      LogConfig: { Type: "none" },
      IpcMode: "private",
    },
  };
}
function fromRequest(req: IncomingMessage) {
  const raw = req.headers["x-ocw-grant"];
  if (
    typeof raw !== "string" ||
    raw.length > 1024 ||
    req.method !== "POST" ||
    req.headers["content-length"] !== "0" ||
    req.headers["transfer-encoding"]
  )
    throw fail();
  return JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
}
function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
export type MessagingBroker = ReturnType<typeof createMessagingBroker>;
export function createMessagingBroker(c: MessagingConfig) {
  const { docker, ns, token, egress } = c;
  if (
    !NAMESPACE_RE.test(ns) ||
    token.length < 32 ||
    !/^ocw-messaging-whatsapp:[a-zA-Z0-9._-]{1,128}$/.test(c.image)
  )
    throw fail();
  const live = new Map<string, Active>(),
    highest = new Map<string, number>(),
    locks = new Map<string, Promise<void>>();
  let closed = false;
  function serial<T>(linkId: string, fn: () => Promise<T>) {
    const result = (locks.get(linkId) ?? Promise.resolve()).then(fn);
    const tail = result
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (locks.get(linkId) === tail) locks.delete(linkId);
      });
    locks.set(linkId, tail);
    return result;
  }
  async function inspect(o: Owner, kind: "container" | "network") {
    const name = names(ns, o)[kind];
    const r = await docker.request(
      "GET",
      kind === "container" ? `/containers/${name}/json` : `/networks/${name}`,
    );
    if (r.status === 404) return null;
    const v = obj(r.body),
      actual = owner(ns, kind === "container" ? obj(v.Config).Labels : v.Labels);
    if (
      r.status !== 200 ||
      !actual ||
      !matches(actual, o) ||
      v.Name !== (kind === "container" ? "/" + name : name) ||
      typeof v.Id !== "string" ||
      !/^[a-f0-9]{64}$/.test(v.Id)
    )
      throw quarantined();
    return { id: v.Id, running: obj(v.State).Running !== false };
  }
  async function remove(o: Owner) {
    const node = await inspect(o, "container"),
      network = await inspect(o, "network");
    if (network) await egress.detachNetwork(names(ns, o).network);
    if (node) {
      if (node.running) {
        const stop = await docker.request("POST", `/containers/${node.id}/stop?t=4`);
        if (![204, 304, 404].includes(stop.status) || (await inspect(o, "container"))?.running)
          throw quarantined();
      }
      const r = await docker.request("DELETE", `/containers/${node.id}`);
      if (![204, 404].includes(r.status) || (await inspect(o, "container"))) throw quarantined();
    }
    if (network) {
      const r = await docker.request("DELETE", `/networks/${network.id}`);
      if (![204, 404].includes(r.status) || (await inspect(o, "network"))) throw quarantined();
    }
  }
  async function retire(entry: Active) {
    if (live.get(entry.grant.linkId) !== entry) return;
    clearTimeout(entry.timer);
    entry.shutdown?.();
    entry.attach.destroy();
    await remove(entry.grant);
    live.delete(entry.grant.linkId);
  }
  function expire(entry: Active) {
    return serial(entry.grant.linkId, () => retire(entry));
  }
  function timer(entry: Active) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => void expire(entry).catch(() => {}),
      Math.max(1, entry.grant.until - Date.now()),
    ).unref();
  }
  async function authorize(g: BrokerGrant) {
    const addr = await egress.attach(
      { orgId: g.organizationId, agentId: g.linkId },
      "messaging",
      names(ns, g).network,
      { epoch: g.epoch, until: g.until },
    );
    return `http://${addr}:3128`;
  }
  async function open(input: unknown) {
    if (closed || !verifyGrant(token, input) || input.op !== "open") throw fail();
    const g = input;
    return serial(g.linkId, async () => {
      if (closed || !verifyGrant(token, g) || g.epoch <= (highest.get(g.linkId) ?? 0)) throw fail();
      const previous = live.get(g.linkId);
      if (previous) {
        if (previous.grant.organizationId !== g.organizationId || g.epoch <= previous.grant.epoch)
          throw fail();
        await retire(previous);
      }
      let step: OpenStep = "network";
      const runtime = await c.runtime();
      const { network, container } = names(ns, g);
      // A pre-existing name is never adopted or removed by a provision request.
      if ((await inspect(g, "network")) || (await inspect(g, "container"))) throw quarantined();
      // ADR-0136: on a sandboxd /28 subnet once Docker's default pools run out (personal workers, phase 34).
      const created = await createBotNetwork((method, path, body) => docker.request(method, path, body), {
        Name: network,
        Internal: true,
        CheckDuplicate: true,
        Driver: "bridge",
        EnableIPv6: false,
        Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
        Labels: labels(ns, g),
      });
      if (created.status !== 201) {
        c.refused?.(step, g.linkId);
        throw fail();
      }
      let attach: Duplex | undefined;
      try {
        step = "proxy";
        const proxy = await authorize(g);
        step = "address";
        const answer = answerGrant(token, g, proxy);
        step = "create";
        const built = await docker.request(
          "POST",
          `/containers/create?name=${container}`,
          workerSpec(c.image, ns, g, runtime),
        );
        if (built.status !== 201) throw fail();
        const node = await inspect(g, "container");
        if (!node || node.id !== obj(built.body).Id) throw quarantined();
        step = "attach";
        attach = await docker.hijack(
          `/containers/${node.id}/attach?stream=1&stdin=1&stdout=1&stderr=0`,
          null,
        );
        attach.on("error", () => attach?.destroy());
        step = "start";
        const start = await docker.request("POST", `/containers/${node.id}/start`);
        if (closed || start.status !== 204 || attach.destroyed || !verifyGrant(token, g)) throw fail();
        step = "bootstrap";
        await sendBootstrap(attach, answer.boot);
        const entry: Active = { grant: g, attach, proxy };
        live.set(g.linkId, entry);
        highest.set(g.linkId, g.epoch);
        timer(entry);
        const close = () => expire(entry);
        attach.once("close", () => void close().catch(() => {}));
        return {
          response: answer.response,
          close,
          relay: (socket: Duplex) => {
            if (attach && !entry.shutdown && live.get(g.linkId) === entry)
              entry.shutdown = relayChild(socket, attach);
            else socket.destroy();
          },
        };
      } catch {
        c.refused?.(step, g.linkId);
        attach?.destroy();
        await remove(g);
        throw fail();
      }
    });
  }
  async function renew(input: unknown) {
    if (closed || !verifyGrant(token, input) || input.op !== "renew") throw fail();
    const g = input;
    return serial(g.linkId, async () => {
      const current = live.get(g.linkId);
      if (
        !current ||
        !matches(g, current.grant) ||
        g.writer !== current.grant.writer ||
        g.until <= current.grant.until ||
        current.grant.until <= Date.now() ||
        current.attach.destroyed ||
        !verifyGrant(token, g)
      )
        throw fail();
      const proxy = await authorize(g);
      if (proxy !== current.proxy || current.grant.until <= Date.now()) throw fail();
      current.grant = g;
      timer(current);
      return answerGrant(token, g, proxy).response;
    });
  }
  async function sweep(now = Date.now()) {
    for (const entry of [...live.values()])
      if (entry.grant.until <= now || entry.attach.destroyed) await expire(entry);
    const filters = encodeURIComponent(JSON.stringify({ label: ["ocw.messaging=1", `ocw.namespace=${ns}`] }));
    for (const path of [`/containers/json?all=1&filters=${filters}`, `/networks?filters=${filters}`]) {
      const r = await docker.request("GET", path);
      if (r.status !== 200 || !Array.isArray(r.body)) throw fail();
      for (const row of r.body) {
        const o = owner(ns, obj(row).Labels);
        if (!o) continue;
        await serial(o.linkId, async () => {
          if (live.has(o.linkId)) return;
          highest.set(o.linkId, Math.max(o.epoch, highest.get(o.linkId) ?? 0));
          await remove(o);
        });
      }
    }
  }
  return {
    open,
    sweep,
    async renewRequest(req: IncomingMessage, res: ServerResponse) {
      req.resume();
      try {
        if (req.url !== "/messaging/renew") throw fail();
        const response = await renew(fromRequest(req));
        res.writeHead(204, { "X-OCW-Answer": encode(response) }).end();
      } catch {
        res.writeHead(403).end();
      }
    },
    async close() {
      closed = true;
      await Promise.allSettled([...locks.values()]);
      for (const item of [...live.values()]) await expire(item);
    },
  };
}
export function registerMessagingBroker(server: Server, broker: MessagingBroker) {
  server.on("upgrade", async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    try {
      if (head.length || req.url !== "/messaging/open" || req.headers.upgrade !== "ocw-messaging-v1")
        throw fail();
      const entry = await broker.open(fromRequest(req));
      if (socket.destroyed) {
        await entry.close();
        return;
      }
      const answer = encode(entry.response);
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ocw-messaging-v1\r\nX-OCW-Answer: ${answer}\r\n\r\n`,
      );
      entry.relay(socket);
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
  });
}
