import { expect, it } from "vitest";
import { makePeer } from "./socket";
import { syntheticPeer } from "./testing-peer";
import { uplink } from "./transport";

it("uses only synthetic signals, accepts no arbitrary message text or destination and erases raw peer output", async () => {
  const seen: unknown[] = [];
  const f = syntheticPeer("730000001", async (op) => {
    seen.push(op);
    return "ok";
  });
  const network = uplink({ hostname: "127.0.0.1", port: 1 });
  const peer = makePeer(
    f.provider,
    { creds: {}, keys: { get: async () => ({}), set: async () => {} } },
    network,
  );
  let frames = 0;
  peer.ev.on("connection.update", () => {
    frames++;
  });
  await peer.connect();
  expect(frames).toBe(1);
  expect(() => f.signal({ kind: "ticket", seq: 1, slot: 1, at: 100, text: "PRIVATE" })).toThrow();
  f.signal({ kind: "open", seq: 1, slot: 1, at: 100 });
  expect(frames).toBe(2);
  await expect(
    peer.sendMessage("untrusted", { text: "PRIVATE", linkPreview: null }, { messageId: "inert" }),
  ).rejects.toThrow();
  await peer.sendMessage(
    "10001@s.whatsapp.net",
    { text: "PRIVATE", linkPreview: null },
    { messageId: "inert" },
  );
  expect(seen).toEqual([{ op: "submit", disclosure: false }]);
  await network.close();
});

it("normalizes every item of an offline batch, retains the alias and blocks a live upgrade during catch-up", async () => {
  const f = syntheticPeer("730000001", async () => "ok");
  const network = uplink({ hostname: "127.0.0.1", port: 1 });
  try {
    const peer = makePeer(
      f.provider,
      { creds: {}, keys: { get: async () => ({}), set: async () => {} } },
      network,
    );
    const { observeIncoming } = await import("./incoming");
    const labels: string[] = [];
    const order: string[] = [];
    peer.ws.prependListener("CB:message", () => order.push("envelope"));
    peer.ev.on("messages.upsert", (data) => {
      order.push("decoded");
      for (const row of observeIncoming(data, false))
        labels.push([row.source, row.text, row.alias ? "paired" : "missing"].join("-"));
    });
    await peer.connect();
    const clock = { at: 1797290000, slot: 2 };
    f.signal({ ...clock, kind: "sync", seq: 1 });
    f.signal({ ...clock, kind: "ticket", seq: 2 });
    f.signal({ ...clock, kind: "offline-baja", seq: 3 });
    f.signal({ ...clock, kind: "offline-alta", seq: 4 });
    f.signal({ ...clock, kind: "unsupported", seq: 5 });
    expect(order).toEqual(Array(4).fill(["envelope", "decoded"]).flat());
    expect(labels).toEqual(["offline-ticket-paired", "offline-BAJA-paired", "offline-ALTA-paired"]);
    await peer.destroy();
  } finally {
    await network.close();
  }
});

it("answers a pairing code request with a fixed code and drives personal history and texts by fixed signals", async () => {
  const f = syntheticPeer("730000001", async () => "ok");
  const network = uplink({ hostname: "127.0.0.1", port: 1 }, true);
  try {
    const creds: Record<string, unknown> = {};
    const peer = makePeer(
      f.provider,
      { creds, keys: { get: async () => ({}), set: async () => {} } },
      network,
      true,
    );
    const seen: { event: string; data: unknown }[] = [];
    for (const event of [
      "connection.update",
      "creds.update",
      "messaging-history.set",
      "messages.upsert",
    ] as const)
      peer.ev.on(event, (data) => seen.push({ event, data }));
    await peer.connect();
    expect(seen.at(-1)?.event).toBe("connection.update");
    const code = await peer.requestPairingCode("34600111222", "ZZZZ9999");
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(creds.pairingCode).toBe(code);
    f.signal({ kind: "pair_code", seq: 1, slot: 1, at: 1797290000 });
    expect(creds.registered).toBe(true);
    expect(
      seen.some(
        (s) => s.event === "connection.update" && (s.data as { connection?: string }).connection === "open",
      ),
    ).toBe(true);
    f.signal({ kind: "personal_history", seq: 2, slot: 3, at: 1797290000 });
    const history = seen.find((s) => s.event === "messaging-history.set")?.data as {
      chats: { id: string }[];
      messages: { key: { remoteJid: string } }[];
    };
    expect(history.chats.map((c) => c.id)).toEqual(["10003@s.whatsapp.net", "120363000000000001@g.us"]);
    expect(history.messages.length).toBeGreaterThan(0);
    f.signal({ kind: "personal_text", seq: 3, slot: 4, at: 1797290000 });
    const live = seen.at(-1)?.data as {
      type: string;
      messages: { key: { remoteJid: string; id: string } }[];
    };
    expect(live.type).toBe("notify");
    expect(live.messages[0]?.key).toMatchObject({ remoteJid: "10004@s.whatsapp.net", id: "personal-3" });
    // On-demand history answers with older fixture messages of the requested chat only.
    const before = seen.length;
    await peer.fetchMessageHistory(
      50,
      { remoteJid: "10003@s.whatsapp.net", fromMe: false, id: "x" },
      1797290000000,
    );
    await new Promise((r) => setImmediate(r));
    const page = seen.slice(before).find((s) => s.event === "messaging-history.set")?.data as {
      syncType: number;
      messages: { key: { remoteJid: string } }[];
    };
    expect(page.syncType).toBe(6);
    expect(page.messages.every((m) => m.key.remoteJid === "10003@s.whatsapp.net")).toBe(true);
    // Sends reach only fixture chats, the fixture group included.
    await peer.sendMessage(
      "120363000000000001@g.us",
      { text: "Hecho", linkPreview: null },
      { messageId: "g" },
    );
    await expect(
      peer.sendMessage("120363999999999999@g.us", { text: "x", linkPreview: null }, { messageId: "h" }),
    ).rejects.toThrow();
    await peer.destroy();
  } finally {
    await network.close();
  }
});
