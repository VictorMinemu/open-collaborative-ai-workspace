import { BOT_SEARCH_KINDS } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { hybridSearch } from "./hybrid";
import { readableSet } from "./readable";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});
async function matches(q: string) {
  const { core, memory } = s.stack.built;
  return core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    const readable = await readableSet(tx, core, { userId: s.anaId, memory });
    return (await hybridSearch(tx, core, { q, readable, kinds: BOT_SEARCH_KINDS, limit: 10 })).hits.map(
      (h) => h.id,
    );
  });
}
async function retry(kind: "attachment" | "card" | "saved_file", id: string, sourceVersion = 1) {
  const { core } = s.stack.built;
  await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
    core.jobs.sendInTx(tx, "search.document", { organizationId: s.orgA, id, kind, sourceVersion }),
  );
  await core.jobs.drain("search.document");
  return (
    await s.su.query(
      "select title,body,source_version from app.search_documents where coalesce(card_message_id,attachment_id,saved_file_id)=$1",
      [id],
    )
  ).rows;
}
it("an edit invalidates a card synchronously. An earlier job cannot resurrect it", async () => {
  expect(await matches("pipeline")).toContain(s.ids.boardCard);
  await s.su.query(
    "update app.board_cards set title='New scope',fields='{}',version=version+1 where message_id=$1",
    [s.ids.boardCard],
  );
  expect(await matches("pipeline")).not.toContain(s.ids.boardCard);
  expect(await retry("card", s.ids.boardCard)).toEqual([]);
  expect((await retry("card", s.ids.boardCard, 2))[0]).toMatchObject({
    title: "New scope",
    source_version: 2,
  });
  await s.su.query("update app.messages set deleted_at=now() where id=$1", [s.ids.boardCard]);
  expect(await retry("card", s.ids.boardCard, 2)).toEqual([]);
  expect(await matches("scope")).not.toContain(s.ids.boardCard);
});
it("detached, mismatched, unready, purged or deleted attachments never return, even from late jobs", async () => {
  expect(await matches("invoices")).toContain(s.ids.file);
  for (const [assignment, values] of [
    ["message_id=null", []],
    ["message_id=$2", [s.ids.privateMessage]],
    ["message_id=$2,status='pending'", [s.ids.salesMessage]],
    ["status='ready',purged_at=now()", []],
    ["purged_at=null,deleted_at=now()", []],
  ] as const) {
    await s.su.query(`update app.attachments set ${assignment} where id=$1`, [s.ids.file, ...values]);
    expect(await retry("attachment", s.ids.file)).toEqual([]);
    expect(await matches("invoices")).not.toContain(s.ids.file);
  }
});
it("a redacted message and its attachment both disappear before another sweep", async () => {
  await s.su.query(
    "update app.attachments set message_id=$2,status='ready',purged_at=null,deleted_at=null where id=$1",
    [s.ids.file, s.ids.salesMessage],
  );
  await s.su.query(
    `insert into app.search_documents(organization_id,source_kind,attachment_id,conversation_id,source_version,title,body)
      values ($1,'attachment',$2,$3,1,'report.pdf','invoices')`,
    [s.orgA, s.ids.file, s.conv.ventas],
  );
  expect(await matches("invoices")).toContain(s.ids.file);
  expect(await matches("entrega")).toContain(s.ids.salesMessage);
  await s.su.query("update app.messages set deleted_at=now(),body='' where id=$1", [s.ids.salesMessage]);
  expect(await retry("attachment", s.ids.file)).toEqual([]);
  expect(await matches("invoices")).toEqual([]);
  expect(await matches("entrega")).toEqual([]);
});
it("a stale saved-file version has no document even under its owner", async () => {
  expect(await matches("notebook")).toContain(s.ids.anaSaved);
  await s.su.query("update app.saved_files set name='Changed',version=version+1 where id=$1", [
    s.ids.anaSaved,
  ]);
  expect(await retry("saved_file", s.ids.anaSaved)).toEqual([]);
  expect(await matches("notebook")).toEqual([]);
});
it("refuses a ready attachment on a streaming or failed message, or in a Work Zone", async () => {
  const {
    rows: [work],
  } = await s.su.query(
    "insert into app.conversations(organization_id,kind,name) values ($1,'work_session','Work') returning id",
    [s.orgA],
  );
  for (const [conversation, status] of [
    [s.conv.ventas, "streaming"],
    [s.conv.ventas, "failed"],
    [work.id, "sent"],
  ] as const) {
    const parent = await s.message(conversation, "nonlivemessage");
    await s.su.query("update app.messages set status=$2 where id=$1", [parent, status]);
    const {
      rows: [file],
    } = await s.su.query(
      `insert into app.attachments(organization_id,conversation_id,message_id,uploader_id,filename,declared_type,size_bytes,status)
       values ($1,$2,$3,$4,'nonliveattachment.txt','text/plain',10,'ready') returning id`,
      [s.orgA, conversation, parent, s.anaId],
    );
    expect(await retry("attachment", file.id)).toEqual([]);
    expect(await matches("nonliveattachment")).toEqual([]);
    expect(await matches("nonlivemessage")).toEqual([]);
  }
});
