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
