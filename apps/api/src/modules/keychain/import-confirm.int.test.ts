import { KEY_IMPORT_SELECTION } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import * as child from "../../lib/bounded-child";
import { TestClient } from "../../testing";
import { entry, file, ids, preview, route, selection, upload } from "../../testing-key-import";
import { keysBarrier, keysFixture } from "../../testing-keys";
import { getProfiles, profilePassword } from "../../testing-profiles";

const setup = keysFixture();
it("commits exactly the selected profile once, under a live owner proof, without implicit permissions", async () => {
  const f = setup();
  const bytes = file(entry("https://a.test"), entry("https://b.test"), { type: 4 });
  const p = await preview(f, bytes);
  const chosen = ids(p).slice(1);
  const h = await selection(f, p, chosen);
  expect((await upload(f, f.sam, "confirm", bytes, { ...h, [KEY_IMPORT_SELECTION]: "" })).status).toBe(400);
  expect(
    (await upload(f, f.sam, "confirm", bytes, { ...h, [KEY_IMPORT_SELECTION]: ids(p).join(",") })).status,
  ).toBe(403);
  const r = await Promise.all(
    [h, await selection(f, p, chosen)].map((headers) => upload(f, f.sam, "confirm", bytes, headers)),
  );
  expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
  expect(r.find((x) => x.status === 200)?.body).toEqual({ created: 1, skipped: 2 });
  expect((await getProfiles(f.sam)).items).toEqual([
    expect.objectContaining({ origin: "https://b.test", access: "personal", expiresAt: p.profileExpiresAt }),
  ]);
  for (const table of [
    "signin_profile_grants",
    "key_use_grants",
    "vault_items",
    "browser_sessions",
    "signin_private_holds",
  ])
    expect((await f.su.query(`select count(*) from app.${table}`)).rows[0].count).toBe("0");
  expect((await upload(f, f.sam, "confirm", bytes, await selection(f, p, chosen))).status).toBe(409);
});
it("rolls back the entire selection if a later sealed insert fails", async () => {
  const f = setup();
  const bytes = file(entry("https://first.example"), entry("https://last.example"));
  const p = await preview(f, bytes);
  await f.su.query(
    "alter table app.signin_profiles add constraint synthetic_conflict check(origin<>'https://last.example')",
  );
  try {
    const r = await upload(f, f.sam, "confirm", bytes, await selection(f, p, ids(p)));
    expect(r.status).toBe(409);
    expect(
      (
        await f.su.query(
          "select id from app.signin_profiles where origin in ('https://first.example','https://last.example')",
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (await f.su.query("select status from app.key_import_receipts where id=$1", [p.receiptId])).rows[0]
        .status,
    ).toBe("pending");
  } finally {
    await f.su.query("alter table app.signin_profiles drop constraint synthetic_conflict");
  }
});

it("keeps the receipt in one login session and lets cancellation or sign-out win during the real child parse", async () => {
  const f = setup();
  const other = new TestClient(f.stack.baseUrl);
  expect(
    (
      await other.request("POST", "/api/auth/sign-in/email", {
        email: "sam@example.test",
        password: profilePassword,
      })
    ).status,
  ).toBe(200);
  const auth = await f.stack.built.core.identity.authenticate({ cookie: f.sam.cookieHeader });
  if (!auth) throw new Error("Missing synthetic member");
  const bytes = file(entry("https://cancelled.example"));
  for (const mode of ["cancel", "signout"]) {
    const p = await preview(f, bytes);
    const headers = await selection(f, p, ids(p));
    expect((await upload(f, other, "confirm", bytes, headers)).status).toBe(409);
    const url = `${route}/${p.receiptId}`;
    expect((await other.request("DELETE", url)).status).toBe(404);
    const barrier = keysBarrier();
    const run = child.runBoundedChild;
    const spy = vi.spyOn(child, "runBoundedChild").mockImplementationOnce(async (...args) => {
      const parsed = await run(...args);
      await barrier.pause();
      return parsed;
    });
    const completing = upload(f, f.sam, "confirm", bytes, headers);
    try {
      await Promise.race([
        barrier.entered,
        completing.then(() => {
          throw new Error("Expected a parse before the final check");
        }),
      ]);
      if (mode === "cancel") expect((await f.sam.request("DELETE", url)).status).toBe(200);
      else expect((await other.request("DELETE", `/api/v1/me/sessions/${auth.sessionId}`)).status).toBe(200);
    } finally {
      barrier.release();
      spy.mockRestore();
    }
    expect((await completing).status).toBe(mode === "cancel" ? 409 : 403);
    expect(
      (await f.su.query("select id from app.signin_profiles where origin='https://cancelled.example'"))
        .rowCount,
    ).toBe(0);
  }
});
