import { expect, it } from "vitest";
import { createAuthState } from "./auth-state";
import { fakePackage, testStore } from "./testing";

it("round trips binary keys, typed app state, null deletions and serial credential deltas", async () => {
  const lib = fakePackage(),
    store = testStore();
  const a = await createAuthState(lib, store, 0, true);
  const changes = Object.fromEntries(
    ["session", "device-list", "identity-key", "tctoken", "lid-mapping", "app-state-sync-key"].map((kind) => [
      kind,
      { "a/b": { binary: Buffer.of(1, 2, 3) } },
    ]),
  );
  await Promise.all([a.patch({ first: Buffer.of(6) }), a.state.keys.set(changes), a.patch({ second: 7 })]);
  await a.flush();
  const b = await createAuthState(lib, store, store.revision(), false);
  expect(Buffer.isBuffer(b.state.creds.first)).toBe(true);
  expect(b.state.creds.second).toBe(7);
  for (const k of Object.keys(changes)) {
    const key = (await b.state.keys.get(k, ["a/b"]))["a/b"];
    expect(key).toMatchObject({ binary: Buffer.of(1, 2, 3) });
    if (k === "app-state-sync-key") expect(key).toHaveProperty("typed", true);
  }
  await b.state.keys.set({ session: { "a/b": null } });
  expect(await b.state.keys.get("session", ["a/b"])).toEqual({});
  expect(store.revision()).toBe(5);
});
it("never resumes with unconfirmed state or a newly minted replacement identity", async () => {
  const lib = fakePackage(),
    store = testStore();
  await expect(createAuthState(lib, store, 1, false)).rejects.toThrow();
  const a = await createAuthState(lib, store, 0, true);
  store.dropAck();
  await expect(a.patch({ v: 1 })).rejects.toThrow();
  await expect(a.flush()).rejects.toThrow();
  await expect(a.state.keys.set({ session: { stub: null } })).rejects.toThrow();
  expect(store.revision()).toBe(2);
});
it("never persists a pairing code, nor the number it was requested for before the account is registered", async () => {
  const lib = fakePackage(),
    store = testStore();
  const a = await createAuthState(lib, store, 0, true);
  const stored = async () => JSON.parse((await store.read([{ kind: "creds", id: "account" }]))[0] ?? "{}");
  // What Baileys 7.1.0 does in requestPairingCode: mutate the creds and emit them whole.
  Object.assign(a.state.creds, {
    pairingCode: "ABCD2345",
    me: { id: "34600111222@s.whatsapp.net", name: "~" },
  });
  await a.patch(a.state.creds);
  let saved = await stored();
  expect(saved).not.toHaveProperty("pairingCode");
  expect(saved).not.toHaveProperty("me");
  expect(JSON.stringify(saved)).not.toMatch(/\d{7,}/);
  // The provider still needs both in memory to finish the pairing.
  expect(a.state.creds.pairingCode).toBe("ABCD2345");
  await a.patch({ registered: true });
  saved = await stored();
  expect(saved).not.toHaveProperty("pairingCode");
  expect(saved.me).toEqual({ id: "34600111222@s.whatsapp.net", name: "~" });
  // A QR pairing (no code requested) keeps today's behaviour: the paired identity persists.
  const qr = testStore();
  const b = await createAuthState(lib, qr, 0, true);
  await b.patch({ me: { id: "34600111333:2@s.whatsapp.net" }, account: { details: "x" } });
  const raw = JSON.parse((await qr.read([{ kind: "creds", id: "account" }]))[0] ?? "{}");
  expect(raw.me).toEqual({ id: "34600111333:2@s.whatsapp.net" });
});
