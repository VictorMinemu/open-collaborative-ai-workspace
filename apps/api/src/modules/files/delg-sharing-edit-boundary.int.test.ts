import { SharedFile } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  incomingApi,
  makeNote,
  savedApi,
  sendShare,
  shareApi,
  shareFile,
  sharingFixture,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture({ OCW_SAVED_FILES_MAX_BYTES: "80" });
it("requires a current editor for content only, retains the warning and charges the original owner's quota", async () => {
  const f = get(),
    file = await makeNote(f.sam);
  const subject = { kind: "person" as const, id: f.alexId };
  await sendShare(f.sam, shareFile(file, subject, "viewer"));
  await sendShare(f.sam, shareFile(file, subject, "editor"));
  const rows = await ok(f.alex.request("GET", incomingApi));
  const list = SharedFile.array().parse(rows.items);
  const pick = (role: string) => SharedFile.parse(list.find((i) => i.role === role));
  const editor = pick("editor"),
    viewer = pick("viewer");
  const change = (item: SharedFile, fields: Record<string, unknown> = {}) =>
    f.alex.request("PATCH", `${incomingApi}/${item.ref.itemId}`, {
      ref: item.ref,
      expectedVersion: 1,
      content: "Check.",
      ...fields,
    });
  expect((await change(viewer)).status).toBe(404);
  for (const fields of [
    { name: "New name" },
    { folder: "Moved/" },
    { ownerId: f.alexId },
    { role: "editor" },
  ])
    expect((await change(editor, fields)).status).toBe(400);
  expect((await f.alex.request("DELETE", `${savedApi}/${file.id}`)).status).toBe(404);
  expect((await f.alex.request("GET", `/api/v1/files/saved/${file.id}/revisions`)).status).toBe(404);
  expect(
    (await f.alex.request("POST", `${shareApi}/preview`, shareFile(file, { kind: "person", id: f.victorId })))
      .status,
  ).toBe(404);
  const warning = await change(editor, { content: `OPENAI_API_KEY=sk-proj-${"Zq9Xw8Vu7T".repeat(3)}` });
  expect(warning.status).toBe(422);
  const full = await change(editor, { content: "P".repeat(70) });
  expect(full.status).toBe(409);
  expect(full.body?.error).toMatchObject({ code: "saved_files_full_bytes" });
  expect((await change(editor)).status).toBe(200);
}, 120000);
