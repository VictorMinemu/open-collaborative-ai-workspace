import { FileShareChoices } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  makeNote,
  reviewShare,
  shareApi,
  shareFile,
  sharingFixture,
  sharingTeam,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("enumerates active people, exact direct team members and all effective private and public channel readers", async () => {
  const f = get();
  const team = await sharingTeam(f);
  const owner = f.victor;
  const note = await makeNote(owner);
  const named = await reviewShare(owner, shareFile(note, { kind: "person", id: f.alexId }));
  expect(named.preview.readers.map((u) => u.id)).toEqual([f.alexId]);
  for (const id of [f.scoutId, f.victorId, f.eveId]) {
    expect(
      (await owner.request("POST", `${shareApi}/preview`, shareFile(note, { kind: "person", id }))).status,
    ).toBe(404);
  }
  const t = await reviewShare(owner, shareFile(note, team.subject, "editor"));
  expect(t.preview.request.role).toBe("editor");
  expect(t.preview.readers.map((u) => u.id)).toEqual([f.alexId]);
  const opened = await ok(owner.request("POST", "/api/v1/channels", { name: "shipping" }));
  const closed = await ok(
    owner.request("POST", "/api/v1/channels", { name: "staff", visibility: "private" }),
  );
  await ok(owner.request("POST", `/api/v1/channels/${closed.id}/members`, { kind: "user", id: f.alexId }));
  await ok(owner.request("POST", `/api/v1/channels/${closed.id}/members`, { kind: "agent", id: f.scoutId }));
  for (const [id, ids] of [
    [opened.id, [f.samId, f.alexId]],
    [closed.id, [f.alexId]],
  ] as const) {
    const { preview } = await reviewShare(owner, shareFile(note, { kind: "channel", id }));
    expect(preview.readers.map((u) => u.id).sort()).toEqual([...ids].sort());
  }
  const names = await f.su.query(
    "update app.org_members set display_name='Same public name' where organization_id=$1 and user_id=any($2::uuid[])",
    [f.orgA, [f.samId, f.alexId]],
  );
  expect(names.rowCount).toBe(2);
  const common = async () =>
    FileShareChoices.parse(await ok(owner.request("GET", `${shareApi}/choices`))).people.filter(
      (person) => person.name === "Same public name",
    );
  const directory = await common();
  expect(directory.map((row) => row.id).sort()).toEqual([f.alexId, f.samId].sort());
  expect(new Set(directory.map((row) => row.detail)).size).toBe(2);
  for (const row of directory) {
    expect(row.detail).toMatch(/joined .*UTC/);
    expect(row.detail).not.toContain(row.id);
  }
  const namedAgain = await reviewShare(owner, shareFile(note, { kind: "person", id: f.samId }));
  const roleAndTime = directory.find((row) => row.id === f.samId)?.detail;
  expect(roleAndTime).toBeDefined();
  expect(namedAgain.preview.subjectDetail).toBe(roleAndTime);
  expect(namedAgain.confirm).not.toHaveProperty("subjectDetail");
  const channel = await reviewShare(owner, shareFile(note, { kind: "channel", id: opened.id }));
  expect(channel.preview.readers).toEqual(expect.arrayContaining(directory));
  const privateRoom = await reviewShare(owner, shareFile(note, { kind: "channel", id: closed.id }));
  expect(privateRoom.preview.readers).toEqual([{ id: f.alexId, name: "Same public name" }]);
  const other = await makeNote(f.sam);
  expect(
    (await f.sam.request("POST", `${shareApi}/preview`, shareFile(other, { kind: "channel", id: closed.id })))
      .status,
  ).toBe(404);
  await ok(owner.request("POST", `/api/v1/members/${f.alexId}/deactivate`));
  expect(await common()).toEqual([{ id: f.samId, name: "Same public name" }]);
  expect((await namedAgain.apply()).status).toBe(409);
  const single = await reviewShare(owner, shareFile(note, { kind: "person", id: f.samId }));
  expect(single.preview).not.toHaveProperty("subjectDetail");
  expect((await owner.request("POST", `${shareApi}/preview`, named.preview.request)).status).toBe(404);
}, 120000);
