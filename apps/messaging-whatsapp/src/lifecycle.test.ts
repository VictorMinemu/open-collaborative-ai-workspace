import { randomUUID } from "node:crypto";
import { setImmediate as turn } from "node:timers/promises";
import { type MessagingFrame, PAIR_CODE_WINDOW_MS } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { startSession } from "./lifecycle";
import { fakePackage, testStore, upsert } from "./testing";
import { createTransport } from "./transport";

async function session(delay?: Promise<void>, lib = fakePackage()) {
  const store = testStore();
  const events: MessagingFrame["kind"][] = [];
  const fragments: number[] = [];
  const network = createTransport("http://172.19.0.2:3128");
  const scope = { organizationId: randomUUID(), linkId: randomUUID(), writer: randomUUID(), epoch: 3 };
  const submit = vi.spyOn(lib.peer, "sendMessage");
  const close = vi.fn();
  const live = vi.fn(() => true);
  const worker = await startSession({
    provider: lib,
    network,
    scope,
    store,
    revision: 0,
    pairing: true,
    live,
    emit: async (e) => {
      events.push(e.kind);
      if (e.kind === "direct") fragments.push("more" in e && e.more ? -e.items.length : e.items.length);
      if (e.kind === "direct") await delay;
    },
    close,
    pause: async () => {},
  });
  const open = () => {
    lib.ev.emit("connection.update", { connection: "open", receivedPendingNotifications: true });
  };
  return { lib, events, fragments, worker, scope, store, close, submit, open, live };
}
it("marks every non-final batch fragment and terminates it before a new notification", async () => {
  const { lib, worker, fragments, open } = await session();
  open();
  await worker.flush();
  for (const length of [1, 32, 33, 64, 65]) {
    lib.ev.emit("messages.upsert", upsert(...Array<string>(length).fill("Ticket")));
  }
  await worker.flush();
  expect(fragments).toEqual([1, 32, -32, 1, -32, 32, -32, -32, 1]);
  await worker.stop(false);
});
it("registers before connect, flushes app deltas, handles a controlled 515 and closes on replacement", async () => {
  const { lib, events, worker, close, store } = await session();
  expect(lib.ev.listenerCount("messages.upsert")).toBe(1);
  lib.ev.emit("connection.update", { qr: "synthetic" });
  lib.ev.emit("creds.update", { first: Buffer.of(1) });
  lib.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  });
  await worker.flush();
  expect(store.revision()).toBe(2);
  expect(events).toContain("qr");
  expect(events).toContain("syncing");
  expect(lib.calls.filter((n) => n === "connect")).toHaveLength(2);
  lib.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 440 } } },
  });
  await worker.flush();
  expect(close).toHaveBeenCalledWith("replaced");
  expect(lib.ev.listenerCount("messages.upsert")).toBe(0);
  expect(lib.calls.at(-1)).toBe("destroy");
});
it("blocks sends until open, offline drain and authenticated ACK; a late batch revokes the ticket", async () => {
  const waiter = Promise.withResolvers<void>();
  const { lib, worker, events, submit, open, scope } = await session(waiter.promise);
  expect(await worker.prepare(randomUUID())).toBeNull();
  open();
  await turn();
  lib.ev.emit("messages.upsert", { ...upsert("test", "BAJA"), type: "append" });
  await turn();
  expect(events).toContain("identity");
  expect(events).toContain("direct");
  waiter.resolve();
  await worker.flush();
  const outboxId = randomUUID();
  const key = await worker.prepare(outboxId);
  if (!key) throw new Error("No ticket");
  const permit = {
    linkId: scope.linkId,
    epoch: scope.epoch,
    providerId: "F".repeat(32),
    outboxId,
    attemptId: randomUUID(),
    peer: "10001@s.whatsapp.net",
    text: "test",
    expiresAt: Date.now() + 2000,
    digest: "f".repeat(64),
  };
  lib.ev.emit("messages.upsert", upsert("PERSONA"));
  expect(await worker.send(key, permit)).toBe("refused");
  expect(submit).not.toHaveBeenCalled();
  await worker.stop(false);
});
it("a lost credential acknowledgement, logout or controller loss never restarts", async () => {
  for (const event of ["ack", "logout", "link"]) {
    const { lib, worker, close, store, live } = await session();
    if (event === "ack") {
      store.dropAck();
      lib.ev.emit("creds.update", { a: 1 });
    }
    if (event === "logout")
      lib.ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
    if (event === "link") {
      live.mockReturnValue(false);
      await worker.stop(false);
    }
    await worker.flush().catch(() => {});
    await turn();
    expect(lib.calls.filter((n) => n === "connect")).toHaveLength(1);
    expect(await worker.prepare(randomUUID())).toBeNull();
    if (event !== "link") expect(close).toHaveBeenCalledOnce();
    expect(lib.calls).toContain("destroy");
  }
});
it("buffers controls received before open and commits them before declaring the initial drain", async () => {
  const { lib, worker, events, open } = await session();
  lib.ev.emit("messages.upsert", { ...upsert("BAJA"), type: "append" });
  open();
  await worker.flush();
  expect(events.slice(-3)).toEqual(["identity", "direct", "drained"]);
  await worker.stop(false);
});
it("persists protocol alias evidence before announcing the drain even if no new text follows", async () => {
  const { lib, worker, events, open } = await session();
  const lid = "90001@lid",
    pn = "111111@s.whatsapp.net";
  lib.ev.emit("lid-mapping.update", { lid, pn });
  lib.ev.emit("lid-mapping.update", { lid: "9999@g.us", pn });
  open();
  await worker.flush();
  expect(events).toContain("mapping");
  expect(events.indexOf("mapping")).toBeGreaterThan(events.indexOf("identity"));
  expect(events.indexOf("mapping")).toBeLessThan(events.indexOf("drained"));
  expect(events.filter((e) => e === "mapping")).toHaveLength(1);
  expect(events).not.toContain("direct");
  lib.ev.emit("messaging-history.set", {
    messages: upsert("Hi").messages,
    contacts: [{}],
    lidPnMappings: [{ lid: "90002@lid", pn: "222222@s.whatsapp.net" }],
  });
  await worker.flush();
  expect(events.filter((e) => e === "mapping")).toHaveLength(2);
  expect(events).not.toContain("direct");
  await worker.stop(false);
});

it("returns control while login is pending and lets the close event own the 515 restart", async () => {
  const lib = fakePackage();
  const initial = Promise.withResolvers<void>(),
    replacement = Promise.withResolvers<void>();
  const starts = vi
    .spyOn(lib.peer, "connect")
    .mockImplementationOnce(() => initial.promise)
    .mockImplementationOnce(() => replacement.promise);
  const starting = session(undefined, lib);
  await turn();
  const available = await Promise.race([starting.then(() => true), turn().then(() => false)]);
  lib.ev.emit("creds.update", { version: 1 });
  lib.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  });
  initial.reject(new Error("Synthetic restart"));
  const { worker, close, events, open } = await starting;
  await turn();
  lib.ev.emit("connection.update", { qr: "synthetic" });
  await turn();
  const responsive = events.includes("qr");
  open();
  replacement.resolve();
  await worker.flush();
  await worker.stop(false);
  expect(available).toBe(true);
  expect(starts).toHaveBeenCalledTimes(2);
  expect(responsive).toBe(true);
  expect(close).not.toHaveBeenCalled();
  expect(events).toEqual(["syncing", "qr", "identity", "drained"]);
});

it("keeps offline controls ahead of delivery while the provider is still buffering", async () => {
  const { lib, worker, events, open } = await session();
  let buffering = true;
  Object.assign(lib.ev, { isBuffering: () => buffering });
  open();
  for (let i = 0; i < 4; i++) await turn();
  const premature = events.includes("drained");
  lib.ev.emit("messages.upsert", { ...upsert("BAJA"), type: "append" });
  buffering = false;
  await worker.flush();
  const ready = await worker.prepare(randomUUID());
  buffering = true;
  const withheld = await worker.prepare(randomUUID());
  buffering = false;
  await worker.stop(false);
  expect(premature).toBe(false);
  expect(events).toEqual(["identity", "direct", "drained"]);
  expect(ready).toBeTruthy();
  expect(withheld).toBeNull();
});

it("fails closed if a connection rejects without a close event", async () => {
  const lib = fakePackage();
  vi.spyOn(lib.peer, "connect").mockRejectedValue(new Error("Synthetic transport failure"));
  const { worker, close } = await session(undefined, lib);
  await turn();
  await worker.flush();
  expect(await worker.prepare(randomUUID())).toBeNull();
  expect(close).toHaveBeenCalledWith("offline");
  await worker.stop(false);
});

it("waits for direct offline nodes still queued for decryption after the provider buffer flushes", async () => {
  const { lib, worker, events, open } = await session();
  const batch = { ...upsert("BAJA"), type: "append" };
  const row = batch.messages.at(0);
  if (!row) throw Error("Missing event");
  const attrs = { id: row.key.id, from: row.key.remoteJid, offline: "1" };
  Object.assign(lib.ev, { isBuffering: () => false });
  lib.ws.emit("CB:message", { attrs });
  open();
  await worker.flush();
  const premature = events.includes("drained");
  const blocked = await worker.prepare(randomUUID());
  // Neither a different peer nor an echo may release this sender's barrier.
  for (const key of [
    { ...row.key, remoteJid: "10009@s.whatsapp.net", remoteJidAlt: "10009@lid" },
    { ...row.key, fromMe: true },
  ])
    lib.ev.emit("messages.upsert", {
      type: "append",
      messages: [{ ...row, key, message: { imageMessage: {} } }],
    });
  await worker.flush();
  const bypassed = events.includes("drained");
  lib.ev.emit("messages.upsert", batch);
  await worker.flush();
  const released = await worker.prepare(randomUUID());
  await worker.stop(false);
  expect(premature || bypassed).toBe(false);
  expect(blocked).toBeNull();
  expect(events).toEqual(["identity", "direct", "drained"]);
  expect(!!released).toBe(true);
  expect(lib.ws.listenerCount("CB:message")).toBe(0);
});

it("revokes an existing grant before an undecoded direct control can race submission", async () => {
  const { lib, worker, submit, open, scope } = await session();
  open();
  await worker.flush();
  const outboxId = randomUUID();
  const ticket = await worker.prepare(outboxId);
  if (!ticket) throw Error("No ticket");
  const batch = upsert("PERSONA");
  const key = batch.messages.at(0)?.key;
  if (!key) throw Error("Missing event");
  lib.ws.emit("CB:message", { attrs: { from: key.remoteJid, id: key.id } });
  const outcome = await worker.send(ticket, {
    linkId: scope.linkId,
    epoch: scope.epoch,
    providerId: "A".repeat(32),
    outboxId,
    attemptId: randomUUID(),
    peer: key.remoteJid,
    text: "Test",
    expiresAt: Date.now() + 2000,
    digest: "e".repeat(64),
  });
  const blocked = await worker.prepare(randomUUID());
  lib.ev.emit("messages.upsert", batch);
  await worker.flush();
  await worker.stop(false);
  expect(outcome).toBe("refused");
  expect(submit).not.toHaveBeenCalled();
  expect(blocked).toBeNull();
});

it("ignores unrelated envelopes and refuses a silent restart past an incomplete direct event", async () => {
  const { lib, worker, open, close } = await session();
  for (const from of ["status@broadcast", "11000@g.us", "10000:2@s.whatsapp.net", "10000@lid"]) {
    lib.ws.emit("CB:message", { attrs: { id: randomUUID(), from, offline: "1" } });
  }
  open();
  await worker.flush();
  const ready = await worker.prepare(randomUUID());
  lib.ws.emit("CB:message", { attrs: { from: "10001@lid", id: randomUUID(), offline: "1" } });
  lib.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  });
  await worker.flush();
  await worker.stop(false);
  expect(!!ready).toBe(true);
  expect(close).toHaveBeenCalledWith("sync");
  expect(lib.calls.filter((k) => k === "connect")).toHaveLength(1);
});

const DAY = 86_400_000;
async function personalSession(
  chats: string[] = [],
  mode: "all" | "chosen" | "none" = "chosen",
  phone?: string,
  namesAfterMs?: number,
  extra: { holdLive?: true; live?: () => boolean; frames?: 2 | 3 | 4 } = {},
) {
  const lib = fakePackage();
  const frames: MessagingFrame[] = [];
  const network = createTransport("http://172.19.0.2:3128", true);
  const scope = { organizationId: randomUUID(), linkId: randomUUID(), writer: randomUUID(), epoch: 3 };
  const close = vi.fn();
  const worker = await startSession({
    provider: lib,
    network,
    scope,
    store: testStore(),
    revision: 0,
    pairing: true,
    personal: {
      scope: { mode, chats, since: Date.now() - 14 * DAY },
      frames: extra.frames ?? 2,
      ...(phone ? { phone } : {}),
      ...(extra.holdLive ? { holdLive: extra.holdLive } : {}),
    },
    ...(namesAfterMs === undefined ? {} : { namesAfterMs }),
    live: extra.live ?? (() => true),
    emit: async (e) => {
      frames.push(e);
    },
    close,
    pause: async () => {},
  });
  const open = () =>
    lib.ev.emit("connection.update", { connection: "open", receivedPendingNotifications: true });
  return { lib, frames, worker, scope, close, open, network };
}
const PA = "34600000001@s.whatsapp.net",
  PB = "34600000002@s.whatsapp.net",
  PG = "120363000000000001@g.us";

it("personal mode accepts the bootstrap, recent and on-demand history within the inline bound; org only the bootstrap", async () => {
  const { lib, worker } = await personalSession();
  const accept = lib.config()?.shouldSyncHistoryMessage;
  if (!accept) throw Error("No configuration");
  const inline = Buffer.of(1);
  expect(accept({ syncType: 0, initialHistBootstrapInlinePayload: inline })).toBe(true);
  for (const syncType of [3, 6]) {
    expect(accept({ syncType })).toBe(true);
    expect(accept({ syncType, fileLength: 1024 })).toBe(true);
    expect(accept({ syncType, fileLength: 64 * 1024 * 1024 })).toBe(false);
    // The phone sends a small account's first chunk inline with no fixed bound: only the archive bound applies.
    expect(accept({ syncType, initialHistBootstrapInlinePayload: Buffer.alloc(256 * 1024 + 1) })).toBe(true);
    expect(accept({ syncType, initialHistBootstrapInlinePayload: Buffer.alloc(16 * 1024 * 1024 + 1) })).toBe(
      false,
    );
  }
  for (const syncType of [1, 2, 4, 5, 7]) expect(accept({ syncType })).toBe(false);
  expect(accept({})).toBe(false);
  await worker.stop(false);
  const org = await session();
  expect(org.lib.config()?.shouldSyncHistoryMessage({ syncType: 3 })).toBe(false);
  expect(org.lib.config()?.shouldSyncHistoryMessage({ syncType: 6 })).toBe(false);
  await org.worker.stop(false);
});

it("a pairing whose phone sends no history asks for the names and says the history is unavailable (ADR-0180)", async () => {
  const { lib, frames, worker, open } = await personalSession([], "chosen", undefined, 30);
  lib.peer.resyncAppState = async (collections) => {
    expect(collections).toEqual(["critical_unblock_low"]);
    lib.ev.emit("contacts.upsert", [
      { id: PA, name: "Agenda" },
      { id: PB, name: "~user", username: "~user" },
      { id: "34600000003@s.whatsapp.net" },
      { id: "10000:18@s.whatsapp.net", name: "Yo" },
    ]);
  };
  lib.peer.groupFetchAllParticipating = async () => ({ [PG]: { id: PG, subject: "Equipo", desc: "x" } });
  open();
  await expect.poll(() => frames.at(-1)?.kind, { timeout: 3000 }).toBe("history_done");
  expect(frames.find((f) => f.kind === "chats")).toEqual({
    kind: "chats",
    items: [
      { jid: PG, group: true, name: "Equipo", nameSource: "subject", lastAt: null },
      { jid: PA, group: false, name: "Agenda", nameSource: "contact", lastAt: null },
      { jid: PB, group: false, name: "~user", nameSource: "push", lastAt: null },
    ],
  });
  expect(frames.at(-1)).toEqual({ kind: "history_done", chats: 3, messages: 0, unavailable: true });
  await worker.stop(false);
});

it("a history that arrives leaves the contact list alone", async () => {
  const { historySet } = await import("./testing");
  const { lib, frames, worker, open } = await personalSession([], "chosen", undefined, 100);
  open();
  lib.ev.emit("messaging-history.set", historySet([PA], 1));
  await new Promise((done) => setTimeout(done, 300));
  expect(lib.calls).not.toContain("contacts");
  expect(frames.filter((f) => f.kind === "history_done")).toEqual([
    { kind: "history_done", chats: 1, messages: 0 },
  ]);
  await worker.stop(false);
});

it("transport allows a history archive only in personal mode, by the exact path the phone announced (ADR-0170)", async () => {
  const { allowData } = await import("./transport");
  const mmg = "https://mmg.whatsapp.net";
  const path = "/v/t62.7114-24/12345_67890_n.enc?ccb=11-4&oh=01_Q5&oe=6789ABCD&_nc_sid=5e03e0";
  const archives = new Set([path]);
  expect(allowData(mmg + path, archives)).toBe(true);
  expect(allowData(mmg + path)).toBe(false);
  expect(allowData(`${mmg}/mms/md-app-state/x.enc`, archives)).toBe(true);
  for (const url of [
    `https://media-mad1-1.cdn.whatsapp.net${path}`,
    `http://mmg.whatsapp.net${path}`,
    `https://mmg.whatsapp.net:8443${path}`,
    `${mmg}${path}&x=1`,
    `${mmg}/v/t62.7114-24/another_n.enc`,
    `${mmg}/mms/image/x.enc`,
  ])
    expect(allowData(url, archives), url).toBe(false);

  const personal = createTransport("http://172.19.0.2:3128", true);
  for (const good of [path, "/o1/v/t24/f2/m269/AQOfixture-name_1?ccb=9-4&oe=6789ABCD"])
    expect(personal.allowArchive(good), good).toBe(true);
  for (const bad of [
    undefined,
    "",
    "//evil.example/x.enc",
    "/v/../x.enc",
    "/v/./x.enc",
    "/v/%2e%2e/x.enc",
    "/v//x.enc",
    "@evil.example/x.enc",
    "/v/x.enc#y",
    "/v/x .enc",
    "/v\\x.enc",
    `/v/${"x".repeat(2048)}`,
  ])
    expect(personal.allowArchive(bad), String(bad)).toBe(false);
  await personal.close();
  const org = createTransport("http://172.19.0.2:3128");
  expect(org.allowArchive(path)).toBe(false);
  await org.close();
});

it("personal history waits for the verified identity, then forwards names, allowed recent messages and counts", async () => {
  const { lib, frames, worker, open } = await personalSession([PA]);
  const { historySet } = await import("./testing");
  lib.ev.emit("lid-mapping.update", { lid: "90001@lid", pn: PB });
  lib.ev.emit("messaging-history.set", historySet([PA, PB, PG], 40));
  await worker.flush();
  expect(frames).toEqual([]);
  open();
  await worker.flush();
  const kinds = frames.map((f) => f.kind);
  expect(kinds.slice(0, 2)).toEqual(["identity", "chats"]);
  expect(kinds).toContain("history_done");
  const personal = frames.flatMap((f) => (f.kind === "personal" ? f.items : []));
  expect(personal.length).toBeGreaterThan(0);
  expect(personal.every((m) => m.chat === PA && m.source === "history")).toBe(true);
  expect(kinds).not.toContain("mapping");
  expect(kinds).not.toContain("direct");
  await worker.stop(false);
});

it("personal live traffic goes through the filter: own and group messages in scope, nothing else, no direct frames", async () => {
  const { lib, frames, worker, open } = await personalSession([PA, PG]);
  const { personalRow } = await import("./testing");
  open();
  await worker.flush();
  lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      personalRow(PA, { text: "Mío", fromMe: true }),
      personalRow(PG, { text: "Grupo", participant: "90001@lid" }),
      personalRow(PB, { text: "Fuera" }),
    ],
  });
  await worker.flush();
  const personal = frames.flatMap((f) => (f.kind === "personal" ? f.items : []));
  expect(personal.map((m) => [m.chat, m.fromMe, m.text])).toEqual([
    [PA, true, "Mío"],
    [PG, false, "Grupo"],
  ]);
  expect(frames.map((f) => f.kind)).not.toContain("direct");
  expect(JSON.stringify(frames)).not.toContain("Fuera");
  worker.setScope({ mode: "chosen", chats: [PB], since: Date.now() - DAY });
  lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [personalRow(PA, { text: "Ya no" }), personalRow(PB, { text: "Ahora sí" })],
  });
  await worker.flush();
  const later = frames.flatMap((f) => (f.kind === "personal" ? f.items : [])).slice(2);
  expect(later.map((m) => m.text)).toEqual(["Ahora sí"]);
  await worker.stop(false);
});

it("sends the counts of messages it could not decrypt before it says it drained (ADR-0201)", async () => {
  const { lib, frames, worker } = await personalSession(["90051@lid"]);
  const { RELEASE_LINES } = await import("./release-log");
  lib.ev.emit("connection.update", { connection: "open" });
  await worker.flush();
  const logger = lib.config()?.logger as { error(o: unknown, m: string): void } | undefined;
  if (!logger) throw Error("No logger");
  // Seven arrive while offline: four cannot be decrypted (three direct, one group), none is stored.
  for (const [author, messageType] of [
    ["90052@lid", "pkmsg"],
    ["90053@lid", "msg"],
    ["90054@lid", "pkmsg"],
    ["90055@lid", "skmsg"],
  ])
    logger.error({ author, messageType }, RELEASE_LINES.decrypting);
  lib.ev.emit("connection.update", { receivedPendingNotifications: true });
  await worker.flush();
  const drainedAt = frames.findIndex((f) => f.kind === "drained");
  expect(drainedAt).toBeGreaterThan(-1);
  const before = frames.slice(0, drainedAt).filter((f) => f.kind === "trace");
  const sum = (w: string) =>
    before.reduce((n, f) => n + (f.kind === "trace" ? ((f.counts as Record<string, number>)[w] ?? 0) : 0), 0);
  expect(sum("undecrypted_direct") + sum("undecrypted_group")).toBe(4);
  await worker.stop(false);
});

// ADR-0201: a message that could not be decrypted, sent again by its sender, and then decrypted. Neutral ids only.
const RESENT_CHAT = "90061@lid";
async function resentSession(frames: 2 | 3 | 4) {
  const session = await personalSession([RESENT_CHAT], "chosen", undefined, undefined, { frames });
  const { RELEASE_LINES } = await import("./release-log");
  const { personalRow } = await import("./testing");
  session.open();
  await session.worker.flush();
  const logger = session.lib.config()?.logger as { error(o: unknown, m: string): void } | undefined;
  if (!logger) throw Error("No logger");
  const id = "3EB0RESENT00000000001";
  const key = { remoteJid: RESENT_CHAT, fromMe: false, id };
  logger.error({ key, author: RESENT_CHAT, messageType: "msg" }, RELEASE_LINES.decrypting);
  // The release keeps a placeholder for it first: no message, the ciphertext stub. That is not a recovery.
  session.lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [{ key, messageTimestamp: Math.floor(Date.now() / 1000), messageStubType: 2 }],
  });
  // Its sender sends it again and it decrypts: the same id, now with its text.
  session.lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [personalRow(RESENT_CHAT, { id, text: "Reenviado" })],
  });
  // The same id again (a duplicate delivery) is not counted twice.
  session.lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [personalRow(RESENT_CHAT, { id, text: "Reenviado" })],
  });
  await new Promise((r) => setTimeout(r, 1_100));
  await session.worker.flush();
  const sum = (w: string) =>
    session.frames.reduce(
      (n, f) => n + (f.kind === "trace" ? ((f.counts as Record<string, number>)[w] ?? 0) : 0),
      0,
    );
  return { ...session, sum };
}
it("counts a message it could not decrypt and later decrypted as recovered, never saying which (ADR-0201)", async () => {
  const { frames, worker, sum } = await resentSession(4);
  expect(sum("undecrypted_direct")).toBe(1);
  expect(sum("undecrypted_recovered")).toBe(1);
  // No id of it leaves the worker in any trace.
  const traces = JSON.stringify(frames.filter((f) => f.kind === "trace"));
  expect(traces).not.toContain("3EB0RESENT");
  expect(traces).not.toContain(RESENT_CHAT);
  await worker.stop(false);
});
it.each([3, 2] as const)("an API that announced frames %i never gets the recovered word", async (version) => {
  const { frames, worker, sum } = await resentSession(version);
  expect(sum("undecrypted_direct")).toBe(1);
  expect(JSON.stringify(frames)).not.toContain("undecrypted_recovered");
  await worker.stop(false);
});
it("remembers a bounded number of undecrypted ids, oldest first out (ADR-0201)", async () => {
  const { UNREADABLE_IDS } = await import("./lifecycle");
  const { lib, frames, worker, open } = await personalSession([RESENT_CHAT], "chosen", undefined, undefined, {
    frames: 4,
  });
  const { RELEASE_LINES } = await import("./release-log");
  const { personalRow } = await import("./testing");
  open();
  await worker.flush();
  const logger = lib.config()?.logger as { error(o: unknown, m: string): void } | undefined;
  if (!logger) throw Error("No logger");
  const id = (i: number) => `3EB0BOUND${String(i).padStart(12, "0")}`;
  for (let i = 0; i <= UNREADABLE_IDS; i++)
    logger.error(
      { key: { remoteJid: RESENT_CHAT, id: id(i) }, author: RESENT_CHAT, messageType: "msg" },
      RELEASE_LINES.decrypting,
    );
  // The first one fell out of memory; the last one is still known.
  lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [personalRow(RESENT_CHAT, { id: id(0) }), personalRow(RESENT_CHAT, { id: id(UNREADABLE_IDS) })],
  });
  await new Promise((r) => setTimeout(r, 1_100));
  await worker.flush();
  const recovered = frames.reduce(
    (n, f) =>
      n + (f.kind === "trace" ? ((f.counts as Record<string, number>).undecrypted_recovered ?? 0) : 0),
    0,
  );
  expect(recovered).toBe(1);
  await worker.stop(false);
});

// ADR-0201: live messages of a never-chosen link wait in memory only, and only as long as the session. Neutral ids.
const HELD_CHAT = "90041@lid";
it.each([
  ["the sync window closes", "window"],
  ["the phone disconnects the link", "disconnect"],
  ["the link passes to another owner", "owner"],
] as const)("forgets the live messages it held for the first choice when %s", async (_, end) => {
  const lease = { live: true };
  const { lib, frames, worker, open } = await personalSession([], "chosen", undefined, undefined, {
    holdLive: true,
    live: () => lease.live,
  });
  const { personalRow } = await import("./testing");
  open();
  await worker.flush();
  lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [personalRow(HELD_CHAT, { text: "Antes de elegir" })],
  });
  await worker.flush();
  expect(worker.held()).toBe(1);
  expect(JSON.stringify(frames)).not.toContain("Antes de elegir");
  if (end === "window") await worker.stop(false);
  if (end === "disconnect")
    lib.ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
  if (end === "owner") {
    // The lease is fenced for the new owner: the next event ends this session.
    lease.live = false;
    lib.ev.emit("connection.update", { receivedPendingNotifications: true });
  }
  await worker.flush().catch(() => {});
  expect(worker.held()).toBe(0);
  worker.setScope({ mode: "chosen", chats: [HELD_CHAT], since: Date.now() - DAY });
  await worker.flush().catch(() => {});
  expect(JSON.stringify(frames)).not.toContain("Antes de elegir");
  await worker.stop(false);
});

it("releases the held live messages of the chats chosen first and deletes the others' (ADR-0201)", async () => {
  const { lib, frames, worker, open } = await personalSession([], "chosen", undefined, undefined, {
    holdLive: true,
  });
  const { personalRow } = await import("./testing");
  open();
  await worker.flush();
  lib.ev.emit("messages.upsert", {
    type: "notify",
    messages: [personalRow(HELD_CHAT, { text: "Elegido" }), personalRow("90042@lid", { text: "No elegido" })],
  });
  await worker.flush();
  expect(worker.held()).toBe(2);
  worker.setScope({ mode: "chosen", chats: [HELD_CHAT], since: Date.now() - DAY });
  await worker.flush();
  const personal = frames.flatMap((f) => (f.kind === "personal" ? f.items : []));
  expect(personal.map((m) => [m.chat, m.text, m.source])).toEqual([[HELD_CHAT, "Elegido", "live"]]);
  expect(JSON.stringify(frames)).not.toContain("No elegido");
  expect(worker.held()).toBe(0);
  await worker.stop(false);
});

it("pairs by code: one request with the number once the socket asks for a QR, one code frame, no QR and no number kept", async () => {
  const phone = "34600111222";
  const writes: string[] = [];
  const capture = (chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(capture);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(capture);
  const logs = (["log", "info", "warn", "error", "debug"] as const).map((k) =>
    vi.spyOn(console, k).mockImplementation((...a) => void writes.push(a.map(String).join(" "))),
  );
  const timers = vi.spyOn(globalThis, "setTimeout");
  try {
    const { lib, frames, worker } = await personalSession([], "chosen", phone);
    const request = vi.spyOn(lib.peer, "requestPairingCode");
    lib.ev.emit("connection.update", { qr: "synthetic-1" });
    await worker.flush();
    lib.ev.emit("connection.update", { qr: "synthetic-2" });
    await worker.flush();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[0]).toBe(phone);
    const codes = frames.filter((f) => f.kind === "code");
    expect(codes).toHaveLength(1);
    expect(codes[0]).toEqual({ kind: "code", value: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{8}$/) });
    expect(frames.map((f) => f.kind)).not.toContain("qr");
    expect(timers.mock.calls.some((c) => c[1] === PAIR_CODE_WINDOW_MS)).toBe(true);
    expect(JSON.stringify(frames)).not.toContain(phone);
    await worker.stop(false);
  } finally {
    out.mockRestore();
    err.mockRestore();
    for (const l of logs) l.mockRestore();
    timers.mockRestore();
  }
  expect(writes.join("\n")).not.toMatch(/\d{7,}/);
});

it("fetches older messages of an allowed chat from its anchor and forwards only the filtered result", async () => {
  const { lib, frames, worker, open } = await personalSession([PA]);
  const { historySet, personalRow } = await import("./testing");
  open();
  await worker.flush();
  lib.ev.emit("messaging-history.set", historySet([PA, PB], 10));
  await worker.flush();
  const fetch = vi.spyOn(lib.peer, "fetchMessageHistory");
  expect(await worker.fetchHistory({ chat: PA, count: 50 })).toEqual({ kind: "ack" });
  expect(fetch).toHaveBeenCalledOnce();
  const [count, key, at] = fetch.mock.calls[0] ?? [];
  expect(count).toBeLessThanOrEqual(50);
  expect(key).toMatchObject({ remoteJid: PA, id: expect.any(String), fromMe: false });
  expect(typeof at).toBe("number");
  frames.length = 0;
  lib.ev.emit("messaging-history.set", {
    syncType: 6,
    chats: [],
    contacts: [],
    messages: [
      personalRow(PA, { text: "Antiguo", at: Date.now() - 3 * DAY }),
      personalRow(PB, { text: "Ajeno", at: Date.now() - 3 * DAY }),
    ],
  });
  await worker.flush();
  const personal = frames.flatMap((f) => (f.kind === "personal" ? f.items : []));
  expect(personal.map((m) => [m.chat, m.text, m.source])).toEqual([[PA, "Antiguo", "history"]]);
  expect(frames.at(-1)).toEqual({ kind: "history_done", chats: 0, messages: 1 });
  const unavailable = { kind: "history_done", chats: 0, messages: 0, unavailable: true };
  // No anchor, or not allowed: nothing asked of the phone.
  expect(await worker.fetchHistory({ chat: PG, count: 10 })).toEqual(unavailable);
  worker.setScope({ mode: "chosen", chats: [PA, PG], since: Date.now() - 14 * DAY });
  expect(await worker.fetchHistory({ chat: PG, count: 10 })).toEqual(unavailable);
  expect(await worker.fetchHistory({ chat: PB, count: 10 })).toEqual(unavailable);
  expect(fetch).toHaveBeenCalledOnce();
  await worker.stop(false);
});

it("after a restart asks older messages from the anchor the API stored, and keeps reading new ones (ADR-0190)", async () => {
  // A fresh worker: nothing of the chat is in memory, only the API's stored newest message key.
  const { lib, frames, worker, open } = await personalSession([PA]);
  const { personalRow } = await import("./testing");
  open();
  await worker.flush();
  const fetch = vi.spyOn(lib.peer, "fetchMessageHistory");
  const before = { id: "3EB0STORED", fromMe: true, at: Date.now() - DAY };
  expect(await worker.fetchHistory({ chat: PA, count: 50, before })).toEqual({ kind: "ack" });
  expect(fetch.mock.calls[0]?.[1]).toEqual({ remoteJid: PA, fromMe: true, id: "3EB0STORED" });
  expect(fetch.mock.calls[0]?.[2]).toBe(before.at);
  // A chat the scope does not allow is never asked, stored anchor or not.
  expect(await worker.fetchHistory({ chat: PB, count: 50, before })).toMatchObject({ unavailable: true });
  expect(fetch).toHaveBeenCalledOnce();
  frames.length = 0;
  lib.ev.emit("messages.upsert", { type: "notify", messages: [personalRow(PA, { text: "Nuevo" })] });
  await worker.flush();
  expect(frames.flatMap((f) => (f.kind === "personal" ? f.items.map((m) => m.text) : []))).toEqual(["Nuevo"]);
  await worker.stop(false);
});

it("sends one prepared personal message to a group, refuses a reused ticket and refuses personal sends in org mode", async () => {
  const { lib, worker, open, scope } = await personalSession([PG]);
  open();
  await worker.flush();
  const submit = vi.spyOn(lib.peer, "sendMessage");
  const outboxId = randomUUID();
  const ticket = await worker.prepare(outboxId);
  if (!ticket) throw Error("No ticket");
  const permit = {
    linkId: scope.linkId,
    epoch: scope.epoch,
    providerId: "B".repeat(32),
    outboxId,
    attemptId: randomUUID(),
    peer: PG,
    text: "Hecho",
    expiresAt: Date.now() + 2000,
    digest: "a".repeat(64),
  };
  expect(await worker.personalSend(ticket, permit)).toBe("submitted");
  expect(await worker.personalSend(ticket, permit)).toBe("refused");
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[0]).toBe(PG);
  // Outside the scope: refused even with a fresh ticket.
  const other = randomUUID();
  const second = await worker.prepare(other);
  if (!second) throw Error("No ticket");
  expect(await worker.personalSend(second, { ...permit, outboxId: other, peer: PB })).toBe("refused");
  await worker.stop(false);
  const org = await session();
  org.open();
  await org.worker.flush();
  const id = randomUUID();
  const t = await org.worker.prepare(id);
  if (!t) throw Error("No ticket");
  expect(await org.worker.personalSend(t, { ...permit, outboxId: id, linkId: org.scope.linkId })).toBe(
    "refused",
  );
  expect(org.submit).not.toHaveBeenCalled();
  await org.worker.stop(false);
});
