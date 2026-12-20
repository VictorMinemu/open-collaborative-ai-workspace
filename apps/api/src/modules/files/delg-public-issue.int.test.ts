import { randomUUID } from "node:crypto";
import { PublicFileIssued, PublicFileLinks } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  enableLinks,
  policy,
  publicBase,
  publicFixture,
  publicList,
  publicReview,
  publicSite,
  singlePublic,
} from "../../testing-public-files";
import { makeNote, replaceNote, savedApi, sendUpload, shareApi } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = publicFixture();
it("binds disclosure to issuer, policy, lifetime and exact inspected text, reveals a value only once", async () => {
  const f = get();
  const note = await makeNote(f.sam, "Inventory.txt", "Report/", "Allowed totals.");
  const selection = singlePublic(note);
  const preview = (target: unknown, revision: number, hours = 24) =>
    f.sam.request("POST", `${publicBase}/preview`, { selection: target, policyRevision: revision, hours });
  expect((await preview(selection, (await policy(f)).revision)).status).toBe(404);
  const { revision } = await enableLinks(f);
  expect((await preview(selection, revision, 25)).status).toBe(409);
  for (const ref of [
    { root: "memory", fileId: randomUUID() },
    { root: "shared", itemId: randomUUID(), version: 1, generation: 1 },
    { root: "attachment", attachmentId: randomUUID() },
  ])
    expect((await preview({ ...selection, ref }, revision)).status).toBe(400);
  expect((await preview({ ...selection, version: 3 }, revision)).status).toBe(409);
  const upload = await sendUpload(f.sam, f.samDm);
  const saved = await ok(f.sam.request("POST", savedApi, { attachmentId: upload.attachmentId }));
  expect(
    (await preview({ kind: "file", ref: { root: "saved", savedFileId: saved.id }, version: 1 }, revision))
      .status,
  ).toBe(404);
  const action = await publicReview(f.sam, selection, revision);
  expect(action.review.items.map((x) => x.name)).toEqual([note.name]);
  expect((await action.issue(f.eve)).status).toBe(404);
  expect((await action.issue(f.victor)).status).toBe(404);
  expect((await action.issue(f.sam, { hours: 1 })).status).toBe(409);
  expect((await action.issue(f.sam, { allowAnyone: false })).status).toBe(400);
  const race = await Promise.all([action.issue(), action.issue()]);
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  const issued = PublicFileIssued.parse(race.find((r) => r.status === 200)?.body);
  expect(issued.origin).toBe(publicSite);
  expect(issued.link.expiresAt).toBe(action.review.expiresAt);
  const management = await ok(f.sam.request("GET", `${publicBase}/links`));
  expect(PublicFileLinks.parse(management).links).toEqual([issued.link]);
  for (const client of [f.victor, f.alex, f.eve])
    expect(await ok(client.request("GET", `${publicBase}/links`))).toEqual({ links: [] });
  const links = (await f.su.query("select * from app.public_file_links")).rows;
  expect(links).toHaveLength(1);
  expect(links[0]?.token_digest).toMatch(/^[0-9a-f]{64}$/);
  for (const evidence of [links, management, action.review, await action.issue(), f.logs])
    expect(JSON.stringify(evidence).includes(issued.token)).toBe(false);
  const pending = await publicReview(f.sam, selection, revision);
  await replaceNote(f.sam, note.id, note.version, "Edited totals.");
  expect((await pending.issue()).status).toBe(409);
}, 120000);

it("freezes selected descendants only and refuses a changed or mixed folder", async () => {
  const f = get(),
    { revision } = await enableLinks(f);
  const picked = await makeNote(f.sam, "Approved.md", "Release/Included/", "Only the approved line.");
  await makeNote(f.sam, "Omitted.txt", "Release/", "Excluded.");
  const sibling = await makeNote(f.sam, "Sister.txt", "Releases/", "Sibling.");
  const folder = (await ok(f.sam.request("GET", `${shareApi}/folders`))).folders.find(
    (x: { path: string }) => x.path === "Release/",
  );
  const selection = {
    kind: "folder",
    folderId: String(folder.id),
    generation: Number(folder.generation),
    items: [{ savedFileId: picked.id, version: picked.version }],
  } as const;
  const invalid = { ...selection, items: [{ savedFileId: sibling.id, version: sibling.version }] };
  expect(
    (
      await f.sam.request("POST", `${publicBase}/preview`, {
        selection: invalid,
        policyRevision: revision,
        hours: 1,
      })
    ).status,
  ).toBe(404);
  const action = await publicReview(f.sam, { ...selection, items: [...selection.items] }, revision);
  const link = PublicFileIssued.parse(await ok(action.issue()));
  const list = await publicList(f, link.token);
  expect(list.items).toEqual([{ itemId: expect.any(String), name: "Approved.md", bytes: picked.size }]);
  expect(JSON.stringify(list)).not.toContain(picked.id);
  const again = await publicReview(f.sam, { ...selection, items: [...selection.items] }, revision);
  await makeNote(f.sam, "New.txt", "Release/");
  expect((await again.issue()).status).toBe(409);
}, 120000);
