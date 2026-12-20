import { randomUUID } from "node:crypto";
import { KEY_IMPORT_LIMITS as cap } from "@ocw/contracts";
import { expect, it } from "vitest";
import { entry, file, ids, preview, route, selection, upload } from "../../testing-key-import";
import { keysCanaries, keysFixture } from "../../testing-keys";

const setup = keysFixture();
it("caps actual bytes before decoding and rejects another content type, ambiguous files and a cross-origin upload", async () => {
  const f = setup();
  const bytes = file(entry());
  for (const stream of [true, false])
    expect((await upload(f, f.sam, "preview", Buffer.alloc(cap.inputBytes + 1, 32), {}, stream)).status).toBe(
      413,
    );
  expect((await upload(f, f.sam, "preview", bytes, { "content-type": "application/json" })).status).toBe(415);
  expect((await upload(f, f.sam, "preview", bytes, { origin: "https://other.invalid" })).status).toBe(403);
  expect((await upload(f, f.sam, "preview", Buffer.from("PK"))).status).toBe(400);
  expect((await f.su.query("select count(*) from app.key_import_receipts")).rows[0].count).toBe("0");
});
it("never stores an export, row labels, private fields or file names, and refuses cancellation from another session or tenant", async () => {
  const f = setup(),
    c = keysCanaries();
  const bytes = file(
    {
      ...entry(),
      name: c.values.input,
      notes: c.values.hidden,
      login: {
        password: c.values.password,
        username: c.values.username,
        uris: [{ uri: "https://portal.example" }],
      },
    },
    { type: 4, name: c.values.path },
  );
  const first = await preview(f, bytes),
    second = await preview(f, bytes);
  expect(first.rows).toHaveLength(2);
  expect(ids(first)).not.toEqual(ids(second));
  const raw = async () =>
    (await f.su.query("select * from app.key_import_receipts order by created_at")).rows;
  expect((await raw()).map((r) => r.status)).toEqual(["cancelled", "pending"]);
  const path = `${route}/${second.receiptId}`;
  for (const user of [f.eve, f.victor]) expect((await user.request("DELETE", path)).status).toBe(404);
  expect((await f.sam.request("DELETE", path)).status).toBe(200);
  expect((await upload(f, f.sam, "confirm", bytes, await selection(f, second, ids(second)))).status).toBe(
    409,
  );
  const stored = await raw();
  c.assertClean(
    first,
    second,
    stored,
    (await f.su.query("select metadata from app.audit_events where organization_id=$1", [f.orgA])).rows,
  );
  expect(JSON.stringify(stored)).not.toContain("portal.example");
  expect(stored.filter((r) => r.status === "pending")).toHaveLength(0);
});
it("rejects foreign, expired, reordered and substituted selections before writing any profile", async () => {
  const f = setup();
  const a = entry(),
    b = entry();
  const bytes = file(a, b);
  const p = await preview(f, bytes);
  const h = await selection(f, p, ids(p));
  expect((await upload(f, f.eve, "confirm", bytes, h)).status).toBe(409);
  expect((await upload(f, f.sam, "confirm", file(b, a), h)).status).toBe(409);
  expect((await upload(f, f.sam, "confirm", bytes, await selection(f, p, [randomUUID()]))).status).toBe(409);
  await f.su.query("update app.key_import_receipts set expires_at=now()-interval '1 second' where id=$1", [
    p.receiptId,
  ]);
  expect((await upload(f, f.sam, "confirm", bytes, h)).status).toBe(409);
  expect((await f.su.query("select * from app.signin_profiles")).rows).toHaveLength(0);
});
