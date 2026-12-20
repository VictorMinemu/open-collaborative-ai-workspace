import { expect, it } from "vitest";
import {
  incomingApi,
  makeNote,
  replaceNote,
  reviewShare,
  shareApi,
  shareFile,
  sharingFixture,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("binds one exact file, person, session and role and consumes a receipt at most once", async () => {
  const f = get(),
    file = await makeNote(f.sam);
  const initial = shareFile(file, { kind: "person", id: f.alexId });
  const { apply, confirm } = await reviewShare(f.sam, initial);
  const route = `${shareApi}/confirm`;
  expect((await f.alex.request("POST", route, confirm)).status).toBe(404);
  expect((await f.eve.request("POST", route, confirm)).status).toBe(404);
  expect((await f.sam.request("POST", route, { ...confirm, role: "editor" })).status).toBe(409);
  expect(
    (await f.sam.request("POST", route, { ...confirm, subject: { kind: "person", id: f.victorId } })).status,
  ).toBe(409);
  const results = await Promise.all([apply(), apply()]);
  expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
  expect(
    (
      await f.su.query(
        "select g.id from app.file_share_grants g join app.file_share_edges e on e.grant_id=g.id where g.review_id=$1",
        [confirm.receiptId],
      )
    ).rowCount,
  ).toBe(1);
  const pending = await reviewShare(f.sam, initial);
  await replaceNote(f.sam, file.id, 1, "Replaced.");
  expect((await pending.apply()).status).toBe(409);
  expect((await ok(f.alex.request("GET", incomingApi))).items).toEqual([]);
}, 120000);
