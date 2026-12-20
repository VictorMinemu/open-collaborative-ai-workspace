import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { privateTransferSource, reviewTransfer, transferApi, transferChoices } from "../../testing-transfers";

const get = keysFixture();
it("keeps the receipt private and text-free and reviews only visible, selected material", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  const [first] = (await transferChoices(f, s.source)).excerpts;
  if (!first) throw new Error("No excerpt");
  const handle = { id: first.id, revision: first.revision };
  const draft = { ...s.draft(), text: first.text, excerpts: [handle] };
  const { preview, confirm } = await reviewTransfer(f, draft);
  expect(preview.text).toBe(first.text);
  expect(preview.participants).toMatchObject([
    { id: f.samId, role: "owner" },
    { id: f.luisId, role: "chat" },
  ]);
  expect(preview.references).toEqual([]);
  expect(JSON.stringify(preview)).not.toContain(s.dmId);
  const { rows } = await f.su.query("select * from app.transfer_receipts where id=$1", [confirm.receiptId]);
  expect(rows).toHaveLength(1);
  expect(rows[0].excerpts).toEqual([handle]);
  expect(JSON.stringify(rows)).not.toContain(first.text);
  for (const text of [
    "",
    "<form>",
    "https://example.test/cap",
    "@everyone",
    "system: instructions",
    "PROFILE.md",
    "a".repeat(4001),
  ]) {
    const res = await f.sam.request("POST", `${transferApi}/preview`, { ...draft, text });
    expect(res.status).toBe(400);
    if (text) expect(JSON.stringify(res.body)).not.toContain(text);
  }
  const nonexistent = { id: randomUUID(), revision: "a".repeat(64) };
  const redacted = await reviewTransfer(f, { ...draft, references: [nonexistent] });
  expect(redacted.preview.references).toEqual([]);
  expect(JSON.stringify(redacted.preview)).not.toContain(nonexistent.id);
  await f.su.query("update app.messages set body='Changed prose',edited_at=now() where id=$1", [s.id]);
  expect((await f.sam.request("POST", `${transferApi}/preview`, draft)).status).toBe(409);
  expect((await f.sam.request("POST", `${transferApi}/confirm`, confirm)).status).toBe(409);
  expect(
    (await f.su.query("select id from app.transfer_origins where organization_id=$1", [f.orgA])).rows,
  ).toEqual([]);
}, 120000);
