import { SharedFileList, ShareFolders } from "@ocw/contracts";
import { expect, it } from "vitest";
import { incomingApi, makeNote, sendShare, shareApi, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("pages only approved descendants with a signed cursor tied to audience and current revision", async () => {
  const f = get();
  const selected = await Promise.all([
    makeNote(f.sam, "Items.txt", "Private/"),
    makeNote(f.sam, "Roadmap.txt", "Private/Next/"),
  ]);
  await makeNote(f.sam, "Sibling.txt", "Private/");
  const { folders } = ShareFolders.parse(await ok(f.sam.request("GET", `${shareApi}/folders`)));
  const chosen = folders.find((x) => x.path === "Private/");
  if (!chosen) throw new Error("No selected folder");
  const grant = await sendShare(f.sam, {
    role: "viewer",
    subject: { kind: "person", id: f.alexId },
    selection: {
      kind: "folder",
      folderId: chosen.id,
      generation: chosen.generation,
      items: selected.map(({ id, version }) => ({ savedFileId: id, version })),
    },
  });
  await makeNote(f.sam, "Added.txt", "Private/Next/");
  const first = SharedFileList.parse(await ok(f.alex.request("GET", `${incomingApi}?limit=1`)));
  expect(first.items).toHaveLength(1);
  if (!first.nextCursor) throw new Error("Expected second item");
  const next = `${incomingApi}?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`;
  const second = SharedFileList.parse(await ok(f.alex.request("GET", next)));
  expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items].sort((a, b) => a.name.localeCompare(b.name))).toMatchObject([
    { name: "Items.txt", relativeFolder: "" },
    { name: "Roadmap.txt", relativeFolder: "Next/" },
  ]);
  for (const text of ["Private", "Sibling.txt", "Added.txt", chosen.id])
    expect(JSON.stringify([first, second])).not.toContain(text);
  for (const client of [f.sam, f.eve, f.victor]) expect((await client.request("GET", next)).status).toBe(409);
  expect((await f.alex.request("GET", `${next}x`)).status).toBe(409);
  await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
  expect((await f.alex.request("GET", next)).status).toBe(409);
  expect((await ok(f.alex.request("GET", incomingApi))).items).toEqual([]);
}, 120000);
