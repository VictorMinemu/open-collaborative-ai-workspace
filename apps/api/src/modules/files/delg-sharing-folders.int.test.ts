import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { makeNote, savedApi, shareApi, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("tracks nested, canonical non-root identities and never revives a retired folder by name", async () => {
  const f = get(),
    path = `${shareApi}/folders`;
  const list = async () =>
    (await ok(f.sam.request("GET", path))).folders as { id: string; path: string; generation: number }[];
  const file = await makeNote(f.sam, "Entry.txt", "Cafe\u0301/Week/");
  await makeNote(f.sam, "Unrelated.txt", "Cafés/");
  const first = (await list()).find((x) => x.path === "Café/");
  if (!first) throw new Error("Missing canonical folder");
  const details = await ok(f.sam.request("GET", `${path}/${first.id}`));
  expect(details.items).toMatchObject([{ id: file.id, relativeFolder: "Week/", canEdit: true }]);
  for (const client of [f.victor, f.eve, f.alex])
    expect((await client.request("GET", `${path}/${first.id}`)).status).toBe(404);
  await ok(f.sam.request("PATCH", `${savedApi}/${file.id}`, { name: "Edited.txt" }));
  const edited = (await list()).find((x) => x.id === first.id);
  expect(edited?.generation).toBeGreaterThan(first.generation);
  await ok(f.sam.request("PATCH", `${savedApi}/${file.id}`, { folder: "" }));
  expect((await list()).map((x) => x.id)).not.toContain(first.id);
  expect((await list()).map((x) => x.path)).toEqual(["Cafés/"]);
  await ok(f.sam.request("PATCH", `${savedApi}/${file.id}`, { folder: "Café/Week/" }));
  const again = (await list()).find((x) => x.path === "Café/");
  expect(again?.id).not.toEqual(first.id);
  for (const stale of [first.id, randomUUID()])
    expect((await f.sam.request("GET", `${path}/${stale}`)).status).toBe(404);
}, 120000);
