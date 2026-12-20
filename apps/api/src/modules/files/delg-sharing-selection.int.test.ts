import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { makeNote, replaceNote, shareApi, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();

it("selects a precise, nonempty reviewed subset, refuses a sibling or stale generation, and never truncates", async () => {
  const f = get();
  const one = await makeNote(f.sam, "One.txt", "Work/"),
    two = await makeNote(f.sam, "Two.txt", "Work/Team/"),
    sibling = await makeNote(f.sam, "Other.txt", "Workshop/");
  const folder = (await ok(f.sam.request("GET", `${shareApi}/folders`))).folders.find(
    (x: { path: string }) => x.path === "Work/",
  );
  const item = { savedFileId: two.id, version: two.version };
  const selection = { kind: "folder", folderId: folder.id, generation: folder.generation, items: [item] };
  const preview = (change: Record<string, unknown> = {}) =>
    f.sam.request("POST", `${shareApi}/preview`, {
      selection: { ...selection, ...change },
      role: "viewer",
      subject: { kind: "person", id: f.alexId },
    });
  expect((await ok(preview())).items).toEqual([
    { id: two.id, version: 1, name: "Two.txt", bytes: two.size, relativeFolder: "Team/" },
  ]);
  for (const invalid of [
    { items: [] },
    { items: [item, item] },
    { path: "../" },
    { items: Array.from({ length: 101 }, () => ({ ...item, savedFileId: randomUUID() })) },
  ])
    expect((await preview(invalid)).status).toBe(400);
  expect((await preview({ items: [{ savedFileId: sibling.id, version: 1 }] })).status).toBe(404);
  await replaceNote(f.sam, two.id, 1, "Second version");
  expect((await preview()).status).toBe(409);
  await makeNote(f.sam, "After.txt", "Work/");
  expect((await preview({ items: [{ savedFileId: one.id, version: 1 }] })).status).toBe(409);
}, 120000);
