import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readKeys, writeKeys } from "./key-store";
import { eventually } from "./testing-telegram";
import { whatsappFixture } from "./testing-whatsapp";

const f = whatsappFixture();
it("commits worker keys as sealed deltas, survives process replacement, rejects the old epoch", async () => {
  const s = f.get(),
    a = await f.setup();
  await a.open();
  const old = a.peer(),
    keys = old.lib.config()?.auth.keys;
  if (!keys) throw new Error("No auth store");
  await keys.set({
    "app-state-sync-key": { "key/one": { payload: Buffer.of(9, 8) } },
    "device-list": { abc: ["one"] },
  });
  const refs = await s.su.query("select kind,handle from app.messaging_credentials where link_id=$1", [
    a.linkId,
  ]);
  expect(refs.rowCount).toBe(3);
  expect(JSON.stringify(refs.rows).includes("key/one")).toBe(false);
  await a.request("disconnect", { expectedRevision: 2, revoke: false });
  await a.request("reconnect", { expectedRevision: 3 });
  await a.ready();
  await a.open();
  const next = a.peer().lib.config()?.auth.keys;
  expect((await next?.get("app-state-sync-key", ["key/one"]))?.["key/one"]).toMatchObject({
    payload: Buffer.of(9, 8),
    typed: true,
  });
  await expect(
    writeKeys(s.core, old.lease, {
      operation: randomUUID(),
      revision: 4,
      changes: [{ kind: "device-list", id: "abc", value: null }],
    }),
  ).rejects.toThrow();
  const current = a.peer().lease;
  await next?.set({ "device-list": { abc: null } });
  await eventually(
    async () => (await readKeys(s.core, current, [{ kind: "device-list", id: "abc" }]))[0] === null,
  );
  expect((await a.status())?.status).toBe("connected");
});
