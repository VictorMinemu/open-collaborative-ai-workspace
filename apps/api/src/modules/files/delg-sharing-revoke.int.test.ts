import { expect, it } from "vitest";
import {
  incomingApi,
  makeNote,
  sendShare,
  shareApi,
  shareFile,
  sharingFixture,
  sharingTeam,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("narrows an editor independently and reports every remaining viewer path without granting a wider role", async () => {
  const f = get(),
    team = await sharingTeam(f);
  const note = await makeNote(f.sam);
  const direct = await sendShare(f.sam, shareFile(note, { kind: "person", id: f.alexId }, "editor"));
  const group = await sendShare(f.sam, shareFile(note, team.subject));
  const access = () =>
    ok(f.sam.request("POST", `${shareApi}/access`, { ref: { root: "saved", savedFileId: note.id } }));
  const remove = () => f.sam.request("POST", `${shareApi}/revoke`, group);
  const roles = async () =>
    (await ok(f.alex.request("GET", incomingApi))).items.map((x: { role: string }) => x.role).sort();
  const readers = (await access()).readers as { id: string; via: string[] }[];
  expect(readers).toHaveLength(1);
  expect(readers[0]?.via.sort()).toEqual([direct.grantId, group.grantId].sort());
  const narrow = await ok(f.sam.request("POST", `${shareApi}/narrow`, direct));
  expect(narrow).toMatchObject({ grantId: direct.grantId, revision: 2 });
  expect(await roles()).toEqual(["viewer", "viewer"]);
  expect((await f.alex.request("POST", `${shareApi}/revoke`, group)).status).toBe(404);
  expect((await f.sam.request("POST", `${shareApi}/revoke`, direct)).status).toBe(409);
  expect((await remove()).status).toBe(200);
  expect((await remove()).status).toBe(200);
  expect((await access()).readers).toMatchObject([{ id: f.alexId, via: [direct.grantId] }]);
  expect(await roles()).toEqual(["viewer"]);
  await ok(f.sam.request("POST", `${shareApi}/revoke`, narrow));
  expect((await access()).readers).toEqual([]);
  expect(await roles()).toEqual([]);
}, 120000);
