import { createHash, randomUUID } from "node:crypto";
import { INTERNAL_SEARCH_LIMITS } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { JobData } from "../../lib/jobs";
import { SEARCH_CANARIES, type SearchWorld, startSearchWorld } from "../../testing-search";
import { attachmentKey } from "../artifact";
import { handleSearchEmbed } from "./embed-jobs";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ storage: true });
});
afterAll(async () => {
  await s?.stop();
});
const index = async (kind: JobData<"search.document">["kind"], id: string, organizationId = s.orgA) => {
  const { core } = s.stack.built;
  await core.db.withTenant({ organizationId, userId: null }, (tx) =>
    core.jobs.sendInTx(tx, "search.document", { organizationId, kind, id, sourceVersion: 1 }),
  );
  await core.jobs.drain("search.document");
  const result = await s.su.query(
    "select * from app.search_documents where coalesce(attachment_id,card_message_id,saved_file_id)=$1",
    [id],
  );
  return result.rows;
};
async function attach(filename: string, contentType: string, bytes: Buffer, declaredSize = bytes.length) {
  const id = randomUUID();
  if (declaredSize <= INTERNAL_SEARCH_LIMITS.indexFileMaxBytes)
    await s.stack.built.storage!.put(
      attachmentKey(s.orgA, s.conv.ventas, id, "original"),
      bytes,
      contentType,
    );
  await s.su.query(
    `insert into app.attachments(id,organization_id,conversation_id,message_id,uploader_id,filename,declared_type,content_type,size_bytes,status,sha256)
     values ($1,$2,$3,$4,$5,$6,$7,$7,$8,'ready',$9)`,
    [
      id,
      s.orgA,
      s.conv.ventas,
      s.ids.salesMessage,
      s.anaId,
      filename,
      contentType,
      declaredSize,
      createHash("sha256").update(bytes).digest("hex"),
    ],
  );
  return (await index("attachment", id))[0];
}
it("extracts a sent PDF in the bounded child and ties it to the live message's channel", async () => {
  const [d] = await index("attachment", s.ids.file);
  expect(d).toMatchObject({
    title: "report.pdf",
    conversation_id: s.conv.ventas,
    owner_user_id: null,
    source_version: 1,
  });
  expect(d.body).toContain("Quarterly invoices");
  expect((await index("attachment", s.ids.file)).map((row) => row.id)).toEqual([d.id]);
});
it("indexes board record fields and refuses a foreign organization job", async () => {
  expect(await index("card", s.ids.boardCard, s.orgB)).toEqual([]);
  const [d] = await index("card", s.ids.boardCard);
  expect(d).toMatchObject({ title: "Account review", conversation_id: s.conv.board, owner_user_id: null });
  expect(d.body).toContain("Quarterly pipeline acme");
});
it("resolves a saved file's real owner without putting the owner in a job", async () => {
  expect(await index("saved_file", s.ids.miaSaved, s.orgB)).toEqual([]);
  const [d] = await index("saved_file", s.ids.miaSaved);
  expect(d).toMatchObject({ owner_user_id: s.miaId, conversation_id: null, body: SEARCH_CANARIES.saved });
  const read = (userId: string | null, organizationId = s.orgA) =>
    s.stack.built.core.db.withTenant(
      { organizationId, userId },
      async (tx) => (await tx.execute(sql`select id from app.search_documents where id=${d.id}`)).rows,
    );
  expect(await read(s.miaId)).toHaveLength(1);
  for (const who of [s.anaId, s.samId, null]) expect(await read(who)).toEqual([]);
  expect(await read(s.leoId, s.orgB)).toEqual([]);
  const jobs = (await s.su.query("select data,output from pgboss.job where name='search.document'")).rows;
  for (const secret of [s.miaId, SEARCH_CANARIES.saved, "report.pdf", "Quarterly"])
    expect(JSON.stringify(jobs)).not.toContain(secret);
});
it("indexes text, Markdown, CSV, JSON and HTML as inert text, capped at the document limit", async () => {
  for (const [name, type] of [
    ["one.txt", "text/plain"],
    ["two.md", "text/markdown"],
    ["three.csv", "text/csv"],
    ["four.json", "application/json"],
    ["five.html", "text/html"],
  ] as const) {
    const d = await attach(name, type, Buffer.from("inertcanary \n"));
    expect(d.title).toBe(name);
    expect(d.body).toContain("inertcanary");
    expect(d.body).not.toContain("\u0000");
  }
  const large = Buffer.alloc(INTERNAL_SEARCH_LIMITS.indexFileMaxBytes, 32);
  large.write("atcap");
  const d = await attach("atcap.md", "text/markdown", large);
  expect(d.body).toContain("atcap");
  expect(d.body.length).toBeLessThanOrEqual(INTERNAL_SEARCH_LIMITS.documentBodyChars);
});
it("keeps only the name for larger or non-text files, including a lying length", async () => {
  for (const row of [
    await attach(
      "huge.txt",
      "text/plain",
      Buffer.from("oversize"),
      INTERNAL_SEARCH_LIMITS.indexFileMaxBytes + 1,
    ),
    await attach("music.mp3", "audio/mpeg", Buffer.from("audiocanary")),
    await attach(
      "wrong.txt",
      "text/plain",
      Buffer.alloc(INTERNAL_SEARCH_LIMITS.indexFileMaxBytes + 1, 97),
      20,
    ),
  ])
    expect(row.body).toBe("");
});

it("keeps Work Zone records outside keyword search, suggestions, documents and embeddings", async () => {
  const q = "exclusiveworkprobe";
  const id = randomUUID();
  await s.su.query(
    "insert into app.conversations(id,organization_id,kind,name) values($1,$2,'work_session',$3)",
    [id, s.orgA, q],
  );
  await s.su.query(
    "insert into app.conversation_members(conversation_id,organization_id,member_kind,member_id,role) values($1,$2,'user',$3,'owner')",
    [id, s.orgA, s.anaId],
  );
  const messageId = await s.message(id, q);
  const fileId = randomUUID();
  await s.su.query(
    `insert into app.attachments(id,organization_id,conversation_id,message_id,uploader_id,filename,declared_type,size_bytes,status)
     values ($1,$2,$3,$4,$5,$6,'text/plain',10,'ready')`,
    [fileId, s.orgA, id, messageId, s.anaId, q + ".txt"],
  );
  expect(await index("attachment", fileId)).toEqual([]);
  let submissions = 0;
  await handleSearchEmbed(
    s.stack.built.core,
    {
      async modelInfo() {
        return "synthetic";
      },
      async embedTexts() {
        submissions++;
        return null;
      },
    },
    { organizationId: s.orgA, id: messageId, kind: "message", sourceVersion: 1 },
  );
  expect(submissions).toBe(0);
  for (const path of ["", "/messages", "/channels", "/people", "/files"]) {
    const response = await s.ana.request("GET", `/api/v1/search${path}?q=${q}`);
    expect(response.status, path).toBe(200);
    for (const value of [id, messageId, fileId, q])
      expect(JSON.stringify(response.body).includes(value)).toBe(false);
  }
});
