import { SavedFile } from "@ocw/contracts";
import { savedFileProvenance } from "@ocw/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { filesApi, makeNote, replaceNote, savedApi, sendUpload, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();

it("binds authorship to the exact new file, editor, version and digest across a restore and a rename", async () => {
  const s = get();
  const original = await makeNote(s.sam);
  const proof = (organizationId: string, userId: string) =>
    s.stack.built.core.db.withTenant({ organizationId, userId }, (tx) =>
      tx
        .select()
        .from(savedFileProvenance)
        .where(eq(savedFileProvenance.savedFileId, original.id))
        .orderBy(savedFileProvenance.version),
    );
  const replacement = await replaceNote(s.sam, original.id, 1, "After stocktake");
  const restored = SavedFile.parse(
    await ok(s.sam.request("POST", `${filesApi}/saved/${original.id}/restore`, { ifVersion: 2, version: 1 })),
  );
  await ok(
    s.sam.request("PATCH", `${savedApi}/${original.id}`, { name: "Renamed.txt", folder: "Personal/" }),
  );
  expect(restored.version).toBe(3);
  expect(
    (await proof(s.orgA, s.samId)).map((row) => [
      row.version,
      row.origin,
      row.authorId,
      row.editorId,
      row.sourceRevision,
      row.trusted,
      row.inherited,
    ]),
  ).toEqual([
    [1, "authored", s.samId, s.samId, null, true, false],
    [2, "edit", s.samId, s.samId, 1, true, false],
    [3, "restore", s.samId, s.samId, 1, true, false],
  ]);
  const rows = await proof(s.orgA, s.samId);
  expect(rows[0]?.digest).toEqual(rows[2]?.digest);
  expect(rows[1]?.digest).not.toEqual(rows[0]?.digest);
  expect(replacement.version).toBe(2);
  for (const user of [s.victorId, s.alexId]) expect(await proof(s.orgA, user)).toHaveLength(0);
  expect(await proof(s.orgB, s.eveId)).toHaveLength(0);
  for (const client of [s.alex, s.victor, s.eve])
    expect(
      (
        await client.request("PATCH", `${savedApi}/${original.id}`, {
          content: "Should not replace",
          expectedVersion: 3,
        })
      ).status,
    ).toBe(404);
}, 120000);

it("records an upload and keeps edited copies and unknown lineage restricted through later changes", async () => {
  const s = get();
  const { attachmentId } = await sendUpload(s.sam, s.samDm);
  const uploaded = SavedFile.parse(await ok(s.sam.request("POST", savedApi, { attachmentId })));
  const copy = SavedFile.parse(
    await ok(
      s.sam.request("POST", savedApi, {
        fromAttachmentId: attachmentId,
        content: "Proposed changes",
        name: "Proposed.txt",
      }),
    ),
  );
  expect(
    (
      await s.sam.request("POST", savedApi, {
        kind: "new",
        fromAttachmentId: attachmentId,
        name: "New.txt",
        content: "Not direct",
      })
    ).status,
  ).toBe(400);
  await replaceNote(s.sam, copy.id, 1, "No longer the same text");
  const rows = async (id: string) =>
    (
      await s.su.query(
        "select origin,trusted,inherited,source_id from app.saved_file_provenance where saved_file_id=$1 order by version",
        [id],
      )
    ).rows;
  expect(await rows(uploaded.id)).toEqual([
    { origin: "upload", trusted: false, inherited: true, source_id: attachmentId },
  ]);
  expect(await rows(copy.id)).toMatchObject([
    { origin: "copy", trusted: false, inherited: true, source_id: attachmentId },
    { origin: "edit", trusted: false, inherited: true },
  ]);
  // Simulate a pre-migration file. No author is inferred from its current owner.
  await s.su.query("delete from app.saved_file_provenance where saved_file_id=$1", [uploaded.id]);
  await replaceNote(s.sam, uploaded.id, 1, "Changed after upgrade");
  expect(await rows(uploaded.id)).toMatchObject([{ origin: "edit", trusted: false, inherited: true }]);
}, 120000);
