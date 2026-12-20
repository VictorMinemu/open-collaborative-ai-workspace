import { SavedFile } from "@ocw/contracts";
import { expect, it } from "vitest";
import { savedApi, sendUpload, shareApi, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();

it("requires a live original parent even after a separate deliberate Save to Files", async () => {
  const f = get();
  const { attachmentId, messageId } = await sendUpload(f.sam, f.samDm, "Inventory.txt");
  const saved = SavedFile.parse(await ok(f.sam.request("POST", savedApi, { attachmentId })));
  const check = (ref: unknown) => f.sam.request("POST", `${shareApi}/source`, { ref });
  const refs = [
    { root: "attachment", attachmentId },
    { root: "saved", savedFileId: saved.id },
  ];
  for (const ref of refs) {
    expect(await ok(check(ref))).toMatchObject({
      item: { name: "Inventory.txt", version: 1 },
      canEdit: false,
    });
    expect((await f.eve.request("POST", `${shareApi}/source`, { ref })).status).toBe(404);
  }
  const copy = SavedFile.parse(
    await ok(
      f.sam.request("POST", savedApi, {
        fromAttachmentId: attachmentId,
        name: "Edited.txt",
        content: "Text",
      }),
    ),
  );
  expect((await check({ root: "saved", savedFileId: copy.id })).status).toBe(404);
  const deleted = await f.sam.request("DELETE", `/api/v1/messages/${messageId}`);
  expect([200, 204]).toContain(deleted.status);
  for (const ref of refs) expect((await check(ref)).status).toBe(404);
  expect((await f.sam.request("GET", `${savedApi}/${saved.id}`)).status).toBe(200);
}, 120000);
