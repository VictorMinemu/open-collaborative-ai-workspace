import { expect, it } from "vitest";
import {
  incomingApi,
  makeNote,
  reviewShare,
  sendShare,
  shareFile,
  sharingFixture,
  sharingTeam,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("removes a team edge on departure, preserves the independent direct path, and fences an earlier review across rejoin", async () => {
  const f = get();
  const team = await sharingTeam(f);
  const note = await makeNote(f.sam);
  const editor = shareFile(note, team.subject, "editor");
  const list = async () =>
    (await ok(f.alex.request("GET", incomingApi))).items as { role: string; name: string }[];
  await sendShare(f.sam, shareFile(note, { kind: "person", id: f.alexId }));
  await sendShare(f.sam, editor);
  const open = await reviewShare(f.sam, editor);
  expect((await list()).map((x) => x.role).sort()).toEqual(["editor", "viewer"]);
  expect([200, 204]).toContain((await team.remove()).status);
  expect((await list()).map((x) => x.role)).toEqual(["viewer"]);
  await team.add();
  expect((await open.apply()).status).toBe(409);
  expect((await list()).map((x) => x.role)).toEqual(["viewer"]);
  await sendShare(f.sam, editor);
  expect((await list()).map((x) => x.role).sort()).toEqual(["editor", "viewer"]);
  await team.add(f.victorId);
  expect((await ok(f.victor.request("GET", incomingApi))).items).toEqual([]);
}, 120000);
