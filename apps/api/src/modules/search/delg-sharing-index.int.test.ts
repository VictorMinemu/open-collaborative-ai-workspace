import { SharedFile } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { incomingApi, makeNote, sendShare, shareApi, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { handleSearchDocument } from "./document-jobs";
import { handleSharedIndex } from "./shared-index";

const get = sharingFixture();
it("isolates the private owner index and refuses to publish a projection revoked while loading bytes", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  if (!storage?.readRange) throw new Error("Expected a local range reader");
  const file = await makeNote(f.sam, "Inventory.md", "", "Review lithograph blue.");
  await handleSearchDocument(core, storage, {
    organizationId: f.orgA,
    id: file.id,
    kind: "saved_file",
    sourceVersion: 1,
  });
  expect((await ok(f.sam.request("GET", "/api/v1/search/files?q=lithograph"))).hits).toHaveLength(1);
  expect((await ok(f.alex.request("GET", "/api/v1/search/files?q=lithograph"))).hits).toEqual([]);
  const publish = async () => {
    const grant = await sendShare(f.sam, shareFile(file, { kind: "person", id: f.alexId }));
    const { ref } = SharedFile.parse((await ok(f.alex.request("GET", incomingApi))).items[0]);
    const { itemId, version, generation } = ref;
    const job = { organizationId: f.orgA, itemId, version, generation };
    const sent = await f.su.query(
      "select data from pgboss.job where name='file_share.index' and data->>'itemId'=$1",
      [itemId],
    );
    expect(sent.rows[0]?.data).toEqual(job);
    return { job, end: async () => ok(f.sam.request("POST", `${shareApi}/revoke`, grant)) };
  };
  const docs = async () => f.su.query("select body from app.file_share_documents");
  const a = await publish();
  await handleSharedIndex(core, storage, null, a.job);
  expect((await docs()).rows[0]?.body).toContain("lithograph");
  for (const userId of [f.samId, f.alexId, f.victorId])
    expect(
      (
        await core.db.withTenant({ organizationId: f.orgA, userId }, (tx) =>
          tx.execute("select * from app.file_share_documents"),
        )
      ).rowCount,
    ).toBe(0);
  await a.end();
  expect((await docs()).rows).toEqual([]);
  const b = await publish(),
    read = storage.readRange.bind(storage);
  const hook = vi.spyOn(storage, "readRange").mockImplementationOnce(async (...args) => {
    const bytes = await read(...args);
    await b.end();
    return bytes;
  });
  try {
    await handleSharedIndex(core, storage, null, b.job);
  } finally {
    hook.mockRestore();
  }
  await handleSharedIndex(core, storage, null, { ...b.job, organizationId: f.orgB });
  expect((await docs()).rows).toEqual([]);
  expect((await ok(f.sam.request("GET", "/api/v1/search/files?q=lithograph"))).hits).toHaveLength(1);
}, 120000);
