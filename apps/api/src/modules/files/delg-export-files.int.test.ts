import { SavedFile, SharedFileList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { exportPersona, withExportOwner } from "../../testing-exports";
import {
  incomingApi,
  makeNote,
  replaceNote,
  savedApi,
  sendShare,
  sendUpload,
  shareFile,
  sharingFixture,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { ownedUploadExport } from "../artifact";
import { createConversationAccess } from "../chat";
import { ownedSavedExport } from "./export-owned";

const get = sharingFixture();
it("uses exact authored revisions and separately authorizes genuine private uploads at the parent", async () => {
  const f = get(),
    { dmId } = await exportPersona(f);
  const note = await makeNote(f.sam, "Daily.md");
  const read = (id: string, user: string | null = f.samId) =>
    withExportOwner(f, (tx) => ownedSavedExport(tx, id), user);
  const first = await read(note.id);
  expect(first).toMatchObject({ sourceKind: "saved", entries: [{ name: "Daily.md" }] });
  for (const user of [f.victorId, f.alexId, null]) expect(await read(note.id, user)).toBeNull();
  const revised = await replaceNote(f.sam, note.id, 1, "Tuesday plans.");
  expect((await read(note.id))?.revisionDigest).not.toBe(first?.revisionDigest);
  await sendShare(f.sam, shareFile(revised, { kind: "person", id: f.alexId }, "editor"));
  const [item] = SharedFileList.parse(await ok(f.alex.request("GET", incomingApi))).items;
  if (!item) throw new Error("Missing editor");
  await ok(
    f.alex.request("PATCH", `${incomingApi}/${item.ref.itemId}`, {
      ref: item.ref,
      expectedVersion: 2,
      content: "Contributed by the editor.",
    }),
  );
  expect(await read(note.id)).toBeNull();
  await replaceNote(f.sam, note.id, 3, "Still partly the editor's.");
  expect(await read(note.id)).toBeNull();
  const { attachmentId, messageId } = await sendUpload(f.sam, dmId);
  const check = () =>
    withExportOwner(f, (tx) =>
      ownedUploadExport(tx, createConversationAccess(f.stack.built.core), attachmentId),
    );
  expect(await check()).toMatchObject({ sourceKind: "attachment", sourceId: attachmentId });
  const saved = SavedFile.parse(await ok(f.sam.request("POST", savedApi, { attachmentId })));
  expect(await read(saved.id)).toBeNull();
  await f.su.query("update app.messages set deleted_at=now() where id=$1", [messageId]);
  expect(await check()).toBeNull();
});
