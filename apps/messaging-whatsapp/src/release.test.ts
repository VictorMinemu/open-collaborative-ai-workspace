import { expect, it, vi } from "vitest";
import { createAuthState } from "./auth-state";
import { installedCandidate } from "./release";
import { makePeer } from "./socket";
import { testStore } from "./testing";
import { createTransport } from "./transport";

it("refuses absent or different packages before invoking a factory", async () => {
  const load = vi.fn(async () => {
    throw new Error("not installed");
  });
  for (const info of [
    null,
    { name: "baileys", version: "7.1.0" },
    { name: "@whiskeysockets/baileys", version: "7.1.1" },
    { name: "@whiskeysockets/baileys", version: "7.1.0-rc" },
  ])
    expect(await installedCandidate(() => info, load)).toBeNull();
  expect(load).not.toHaveBeenCalled();
  expect(
    await installedCandidate(() => {
      throw new Error("missing");
    }, load),
  ).toBeNull();
  expect(
    await installedCandidate(() => ({ name: "@whiskeysockets/baileys", version: "7.1.0" }), load),
  ).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
});

it("imports the exact worker-only release and constructs a closed socket locally", async () => {
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed offline package is missing");
  const store = testStore();
  await createAuthState(provider, store, 0, true);
  const reloaded = await createAuthState(provider, store, 1, false);
  expect(store.revision()).toBe(1);
  const transport = createTransport("http://172.19.0.2:3128");
  const deny = (): never => {
    throw new Error("Network disabled");
  };
  const connect = vi.spyOn(transport.agent, "createConnection").mockImplementation(deny);
  const fetch = vi.spyOn(transport.dispatcher, "dispatch").mockImplementation(deny);
  try {
    const peer = makePeer(provider, reloaded.state, transport);
    // No connect, logout or send is allowed in this check.
    try {
      expect(peer.user === undefined).toBe(true);
      expect(typeof peer.ev.on).toBe("function");
      expect(typeof peer.ev.off).toBe("function");
      expect(typeof peer.ws.prependListener).toBe("function");
      expect(typeof peer.ws.off).toBe("function");
      expect(peer.ws.listenerCount("CB:message")).toBeGreaterThan(0);
      expect(typeof peer.connect).toBe("function");
      expect(typeof peer.sendMessage).toBe("function");
    } finally {
      await peer.destroy();
    }
    expect(connect.mock.calls.length).toBe(0);
    expect(fetch.mock.calls.length).toBe(0);
  } finally {
    connect.mockRestore();
    fetch.mockRestore();
    await transport.close();
  }
});

it("restores each protocol key type through the pinned codec before reconnecting", async () => {
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed codec is missing");
  const { proto } = await import("@whiskeysockets/baileys");
  const storage = testStore();
  const first = await createAuthState(provider, storage, 0, true);
  const binary = Buffer.of(1, 2, 3);
  const pair = { private: binary, public: binary };
  const fixtures: Record<string, unknown> = {
    "pre-key": pair,
    session: binary,
    "sender-key": binary,
    "sender-key-memory": { fixture: true },
    "app-state-sync-key": proto.Message.AppStateSyncKeyData.fromObject({ keyData: binary }),
    "app-state-sync-version": { version: 1, hash: binary, indexValueMap: { example: { valueMac: binary } } },
    "lid-mapping": "synthetic",
    "device-list": ["1", "2"],
    tctoken: { token: binary, timestamp: "1" },
    "identity-key": binary,
  };
  const values = Object.fromEntries(Object.entries(fixtures).map(([kind, v]) => [kind, { "a/b": v }]));
  await first.state.keys.set(values);
  await first.patch({ routingInfo: binary });
  await first.flush();
  const restored = await createAuthState(provider, storage, storage.revision(), false);
  expect(Buffer.isBuffer(restored.state.creds.routingInfo)).toBe(true);
  const encode = (value: unknown) => JSON.stringify(value, provider.BufferJSON.replacer);
  expect(encode(first.state.creds) === encode(restored.state.creds)).toBe(true);
  for (const [kind, v] of Object.entries(fixtures)) {
    const actual = (await restored.state.keys.get(kind, ["a/b"]))["a/b"];
    expect(encode(actual) === encode(v)).toBe(true);
    if (kind === "app-state-sync-key") expect(actual instanceof proto.Message.AppStateSyncKeyData).toBe(true);
  }
  await restored.state.keys.set({ "identity-key": { "a/b": null } });
  expect(Object.keys(await restored.state.keys.get("identity-key", ["a/b"]))).toHaveLength(0);
  storage.dropAck();
  await expect(restored.state.keys.set({ session: { "a/b": null } })).rejects.toThrow();
  await expect(restored.flush()).rejects.toThrow();
  expect(restored.healthy()).toBe(false);
});

it("accepts direct controls decoded by the installed protocol and excludes forwarded context", async () => {
  const { proto } = await import("@whiskeysockets/baileys");
  const { observeIncoming } = await import("./incoming");
  const messages = [
    { conversation: "BAJA" },
    { extendedTextMessage: { text: "PERSONA" } },
    { extendedTextMessage: { text: "BAJA", contextInfo: { isForwarded: true } } },
    { extendedTextMessage: { text: "PERSONA", contextInfo: { forwardingScore: 1 } } },
    { extendedTextMessage: { text: "BAJA", contextInfo: { forwardedNewsletterMessageInfo: {} } } },
    { extendedTextMessage: { text: "PERSONA", contextInfo: { businessMessageForwardInfo: {} } } },
    { extendedTextMessage: { text: "ALTA", contextInfo: { isForwarded: true } } },
    { extendedTextMessage: { text: "Other", contextInfo: { quotedMessage: { conversation: "BAJA" } } } },
  ].map((value, i) => ({
    key: { id: "local-" + i, fromMe: false, remoteJid: "111111@s.whatsapp.net" },
    messageTimestamp: 1797200000,
    message: proto.Message.decode(proto.Message.encode(proto.Message.fromObject(value)).finish()),
  }));
  const rows = observeIncoming({ type: "append", messages }, true);
  expect(rows.map((r) => r.id)).toEqual(["local-0", "local-1"]);
  expect(rows.every((r) => r.source === "offline")).toBe(true);
  const envelopes = messages.map((m) => proto.WebMessageInfo.fromObject(m));
  const recovered = observeIncoming({ type: "notify", requestId: "local", messages: envelopes }, true);
  expect(recovered.map((r) => r.id)).toEqual(["local-0", "local-1"]);
  expect(recovered.every((r) => r.source === "recovered")).toBe(true);
});

it("persists the pinned release's full first pre-key batch as one revision", async () => {
  const { INITIAL_PREKEY_COUNT } = await import("@whiskeysockets/baileys");
  const provider = await installedCandidate();
  if (!provider) throw new Error("Reviewed codec is missing");
  expect(INITIAL_PREKEY_COUNT).toBe(812);
  const store = testStore();
  const first = await createAuthState(provider, store, 0, true);
  const pair = { private: Buffer.alloc(32, 1), public: Buffer.alloc(32, 2) };
  const keys = Object.fromEntries(
    Array.from({ length: INITIAL_PREKEY_COUNT }, (_, i) => [String(i + 1), pair]),
  );
  await first.state.keys.set({ "pre-key": keys });
  await first.flush();
  expect(store.revision()).toBe(2);
  const second = await createAuthState(provider, store, 2, false);
  const restored = await second.state.keys.get("pre-key", Object.keys(keys));
  expect(Object.keys(restored)).toHaveLength(INITIAL_PREKEY_COUNT);
  expect(
    Object.values(restored).every(
      (v) =>
        !!v &&
        typeof v === "object" &&
        "private" in v &&
        Buffer.isBuffer(v.private) &&
        v.private.equals(pair.private),
    ),
  ).toBe(true);
});
