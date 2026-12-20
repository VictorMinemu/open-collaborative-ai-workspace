import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cellTopic, type PrivateTurns } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { useBackground } from "../../testing-background";
import { ok, type Res, SANDBOX_CELL_TOKEN } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { selectPrivateConnection } from "./private-capabilities";

const f = useBackground();
const sockets: WebSocket[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0))
    if (socket.readyState !== WebSocket.CLOSED) {
      const closed = once(socket, "close");
      socket.terminate();
      await closed;
    }
});

async function connect(token = SANDBOX_CELL_TOKEN) {
  const { s } = f.get();
  const socket = new WebSocket(`${s.stack.baseUrl.replace("http", "ws")}/agent-channel/v1/ws`, {
    headers: { authorization: `Bearer ${token}` },
  });
  sockets.push(socket);
  const raw: string[] = [];
  const seen = new Map<string, () => void>();
  socket.on("message", (frame) => {
    const text = String(frame);
    raw.push(text);
    for (const [id, resolve] of seen)
      if (text.includes(id)) {
        seen.delete(id);
        resolve();
      }
  });
  await once(socket, "open");
  const until = (id: string) =>
    raw.some((v) => v.includes(id)) ? Promise.resolve() : new Promise<void>((r) => seen.set(id, r));
  return {
    socket,
    raw,
    until,
    sub(privateTurns?: PrivateTurns, organizationId = s.orgA) {
      socket.send(JSON.stringify({ op: "sub", topic: cellTopic(organizationId), afterSeq: 0, privateTurns }));
    },
  };
}
function subscription(): PrivateTurns {
  return { version: 1, helpers: true, reviews: false, connectionId: randomUUID() };
}
function setup() {
  const { s, core } = f.get();
  const deps = { core, perms: createPermissionService(core) };
  const select = (org = s.orgA) =>
    core.db.withTenant({ organizationId: org, userId: null }, (tx) =>
      selectPrivateConnection(tx, deps, "helper"),
    );
  const append = async (privateTurns?: PrivateTurns) => {
    const eventId = randomUUID();
    const type = privateTurns ? "agent.helper.v1" : "agent.mention.v1";
    const event = {
      type,
      eventId,
      agentId: s.scoutId,
      organizationId: s.orgA,
      cellId: s.orgA,
      ...(privateTurns ? { laneId: randomUUID(), connectionId: privateTurns.connectionId } : {}),
    };
    await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
      core.realtime.appendEvent(tx, cellTopic(s.orgA), type, event),
    );
    return event;
  };
  return { s, core, select, append };
}
it("keeps private identifiers out of old, duplicate, historical and foreign sockets without changing ordinary fan-out", async () => {
  const { s, select, append } = setup();
  const old = await connect(),
    bound = await connect(),
    duplicate = await connect();
  const current = subscription();
  old.sub();
  bound.sub(current);
  await Promise.all([old.until("subscribed"), bound.until("subscribed")]);
  expect(await select()).toMatchObject(current);
  expect(await select(s.orgB)).toBeNull();
  duplicate.sub(current);
  await duplicate.until("subscribed");
  const hidden = await append(current);
  const ordinary = await append();
  await Promise.all([old, bound, duplicate].map((c) => c.until(ordinary.eventId)));
  expect(bound.raw.join("")).toContain(hidden.eventId);
  for (const client of [old, duplicate]) {
    expect(client.raw.join("")).not.toContain(hidden.eventId);
    expect(client.raw.join("")).not.toContain(hidden.laneId);
  }
  const replay = await connect();
  replay.sub(subscription(), s.orgB);
  await replay.until("forbidden");
  replay.sub();
  await replay.until("subscribed");
  expect(replay.raw.join("")).not.toContain(hidden.eventId);
  expect(replay.raw.join("")).toContain(ordinary.eventId);
  const fresh = await connect();
  const next = subscription();
  fresh.sub(next);
  await fresh.until("subscribed");
  expect(fresh.raw.join("")).not.toContain(hidden.eventId);
  expect(await select()).toMatchObject(next);
  const closed = once(bound.socket, "close");
  bound.socket.close();
  await closed;
  const later = await append(next);
  await fresh.until(later.eventId);
  expect(await select()).toMatchObject(next);
});
it("rechecks the selected socket after buffering and denies a rotated cell before serializing a single private frame", async () => {
  const { s, core, append, select } = setup();
  const rotate = async () =>
    String((await ok(s.victor.request("POST", "/api/v1/agent-cell/token") as Promise<Res>)).token);
  const owner = await connect(await rotate());
  const current = subscription();
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const replay = core.realtime.replay.bind(core.realtime);
  vi.spyOn(core.realtime, "replay").mockImplementationOnce(async (...args) => {
    const history = await replay(...args);
    entered.resolve();
    await resume.promise;
    return history;
  });
  owner.sub(current);
  await entered.promise;
  const queued = await append(current);
  const barrier = await append();
  await rotate();
  resume.resolve();
  await owner.until(barrier.eventId);
  expect(owner.raw.join("")).not.toContain(queued.eventId);
  expect(await select()).toBeNull();
  const refused = await append(current);
  const done = await append();
  await owner.until(done.eventId);
  expect(owner.raw.join("")).not.toContain(refused.eventId);
});
it("refuses an expired socket and an authenticated request carrying another socket's nonce", async () => {
  const { s, core, select, append } = setup();
  const owner = await connect();
  const current = subscription();
  owner.sub(current);
  await owner.until("subscribed");
  expect(await select()).toMatchObject(current);
  const deps = { core, perms: createPermissionService(core) };
  await core.db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
    expect(await selectPrivateConnection(tx, deps, "review")).toBeNull();
    expect(await selectPrivateConnection(tx, deps, "helper", { connectionId: randomUUID() })).toBeNull();
    expect(
      await selectPrivateConnection(tx, deps, "helper", {
        connectionId: current.connectionId,
        socketId: randomUUID(),
      }),
    ).toBeNull();
  });
  await core.bus.pub.expire(`ocw:cell:{${s.orgA}}:private`, 0);
  expect(await select()).toBeNull();
  const hidden = await append(current);
  await owner.until((await append()).eventId);
  expect(owner.raw.join("")).not.toContain(hidden.eventId);
});
