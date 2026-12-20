import { SearchFilesResult, SharedFileList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { incomingApi, makeNote, sendShare, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { handleSharedIndex } from "./shared-index";

const get = sharingFixture();
it("scores only the current projection and never confuses a Saved ID with a shared item", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  const files = async (who: typeof f.alex) =>
    SearchFilesResult.parse(await ok(who.request("GET", "/api/v1/search/files?q=amethyst&limit=1")));
  const add = async (who: typeof f.alex, id: string, name: string, content: string) => {
    const file = await makeNote(f.sam, name, "Proprietary/", content);
    await sendShare(f.sam, shareFile(file, { kind: "person", id }));
    const list = SharedFileList.parse(await ok(who.request("GET", incomingApi)));
    const item = list.items.find((x) => x.name === name);
    if (!item) throw new Error("Missing projection");
    const { itemId, version, generation } = item.ref;
    await handleSharedIndex(core, storage, null, { organizationId: f.orgA, itemId, version, generation });
    return { source: file.id, ref: item.ref };
  };
  const good = await add(f.alex, f.alexId, "Guide.txt", "Select one amethyst.");
  const before = await files(f.alex);
  expect(before).toMatchObject({
    hits: [],
    meaning: false,
    nextCursor: null,
    sharedFiles: [{ ref: good.ref, name: "Guide.txt" }],
  });
  for (let n = 0; n < 4; n++) await add(f.victor, f.victorId, `Hidden ${n}.txt`, "amethyst ".repeat(110));
  expect(await files(f.alex)).toEqual(before);
  expect(JSON.stringify(before)).not.toContain(good.source);
  expect(JSON.stringify(before)).not.toContain("Proprietary");
  expect((await files(f.eve)).sharedFiles ?? []).toEqual([]);
  expect((await files(f.victor)).sharedFiles?.[0]?.name).toContain("Hidden");
  const narrowed = await ok(f.alex.request("GET", `/api/v1/search/files?q=amethyst&in=${f.samDm}`));
  expect(narrowed.sharedFiles ?? []).toEqual([]);
}, 120000);
