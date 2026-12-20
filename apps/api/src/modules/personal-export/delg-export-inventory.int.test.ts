import { randomUUID } from "node:crypto";
import { PersonalExportChoices, PersonalExportStatus } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { exportMemory, exportPersona, exportSkill, withExportOwner } from "../../testing-exports";
import {
  makeNote,
  replaceNote,
  sendShare,
  sendUpload,
  shareFile,
  sharingFixture,
} from "../../testing-sharing";
import { startTaskFor } from "../../testing-tasks";
import { ok } from "../../testing-tool-approvals";
import { exportContext } from "./context";
import { currentExport, lockExport } from "./request";

const get = sharingFixture();
const api = "/api/v1/me/exports";
it("freezes each source in the owner's scope and excludes derived files, internal memory and later additions", async () => {
  const f = get(),
    { agentId, dmId } = await exportPersona(f);
  const { add } = await exportMemory(f, agentId);
  const memory = await add("Notes.md");
  const note = await makeNote(f.sam);
  const foreign = await makeNote(f.alex, "Their list.txt");
  await sendShare(f.alex, shareFile(foreign, { kind: "person", id: f.samId }));
  const unsafe = await makeNote(
    f.sam,
    "Private references.txt",
    "",
    "Work directory is /home/alice/private.",
  );
  const skill = await exportSkill(f);
  const { taskId, event } = await startTaskFor(f, {
    who: f.sam,
    conversationId: dmId,
    agentId,
    handle: null,
  });
  const choices = PersonalExportChoices.parse(
    await ok(f.sam.request("GET", `${api}/choices?category=files`)),
  );
  expect(choices.items.map((item) => item.id)).toEqual([note.id]);
  expect(JSON.stringify(choices)).not.toContain(unsafe.name);
  // Finish the task-start turn before submitting the upload. A draft queued
  // behind a running turn is intentionally excluded from the source set.
  await ok(f.cell(`/turns/${event.eventId}/done`, { agentId, outcome: "replied" }));
  const { attachmentId, messageId } = await sendUpload(f.sam, dmId);
  const uploaded = PersonalExportChoices.parse(
    await ok(f.sam.request("GET", `${api}/choices?category=files`)),
  );
  expect(uploaded.items.map(({ id }) => id).sort()).toEqual([note.id, attachmentId].sort());
  const request = { idempotencyKey: randomUUID(), categories: ["files", "skills", "memory", "tasks"] };
  const result = PersonalExportStatus.parse(await ok(f.sam.request("POST", api, request), 202));
  expect(result.status).toBe("queued");
  expect(result.included).toBe(5);
  expect(result.excluded).toContainEqual({ reason: "sensitive", count: 1 });
  const frozen = async () =>
    (
      await f.su.query(
        "select source_id,source_kind,permission_digest,provenance_digest,revision_digest from app.personal_export_items where export_id=$1 order by ordinal",
        [result.id],
      )
    ).rows;
  const first = await frozen();
  expect(first.map((r) => r.source_id).sort()).toEqual([memory, note.id, skill, taskId, attachmentId].sort());
  for (const row of first)
    for (const key of ["revision_digest", "provenance_digest", "permission_digest"])
      expect(row[key]).toMatch(/^[a-f0-9]{64}$/u);
  // Observe a competing writer on a separate app-role connection, without
  // waiting on a timer. Only this exact inventory stays pinned through commit.
  const later = await makeNote(f.sam, "Later notes.txt");
  const writable = () =>
    withExportOwner(f, async (tx) => {
      const ids = [];
      for (const query of [
        sql`select id from app.saved_files where id in (${note.id},${later.id}) for update skip locked`,
        sql`select id from app.skills where id=${skill} for update skip locked`,
        sql`select id from app.memory_files where id=${memory} for update skip locked`,
        sql`select id from app.bot_tasks where id=${taskId} for update skip locked`,
        sql`select id from app.attachments where id=${attachmentId} for update skip locked`,
        sql`select id from app.messages where id=${messageId} for update skip locked`,
        sql`select id from app.conversations where id=${dmId} for update skip locked`,
      ])
        for (const row of (await tx.execute(query)).rows) ids.push(row.id);
      return ids.sort();
    });
  const all = [later.id, memory, note.id, skill, taskId, attachmentId, messageId, dmId].sort();
  expect(await writable()).toEqual(all);
  const { core, memory: service, storage } = f.stack.built;
  const ctx = exportContext(core, { memory: service, storage });
  await withExportOwner(f, async (tx) => {
    const row = await lockExport(tx, result.id);
    if (!row) throw new Error("Missing owner inventory");
    expect((await currentExport(ctx, tx, row)).status).toBe("queued");
    expect(await writable()).toEqual([later.id]);
  });
  expect(await writable()).toEqual(all);
  expect((await ok(f.sam.request("GET", `${api}/${result.id}`))).status).toBe("queued");
  expect(await frozen()).toEqual(first);
  await replaceNote(f.sam, note.id, 1, "Changed after the export.");
  const invalid = PersonalExportStatus.parse(await ok(f.sam.request("GET", `${api}/${result.id}`)));
  expect(invalid.status).toBe("changed");
  expect(await frozen()).toEqual(first);
});

it("refuses ambiguous file IDs split across raw choice batches", async () => {
  const f = get();
  const { attachmentId } = await sendUpload(f.sam, f.samDm, "Boundary.txt");
  const prefix = randomUUID().slice(0, -4);
  const cursor = `${prefix}0000`;
  // Thirty-one unverified rows precede one ID used by both tables. Neither
  // side of the collision may be silently dropped when the raw scan resumes.
  const batch = await f.su.query(
    `insert into app.saved_files(id,organization_id,owner_user_id,name,object_key,size_bytes,content_type,sha256)
     select ($1::text || lpad(n::text,4,'0'))::uuid,$2,$3,'Boundary ' || n || '.txt',
            $1::text || n,12,'text/plain',repeat('b',64) from generate_series(1,32) n`,
    [prefix, f.orgA, f.samId],
  );
  expect(batch.rowCount).toBe(32);
  const duplicate = await f.su.query(
    `insert into app.attachments(id,organization_id,conversation_id,message_id,uploader_id,filename,declared_type,size_bytes,status)
     select $1,organization_id,conversation_id,message_id,uploader_id,filename,declared_type,size_bytes,'ready'
     from app.attachments where id=$2 and organization_id=$3 and uploader_id=$4`,
    [`${prefix}0032`, attachmentId, f.orgA, f.samId],
  );
  expect(duplicate.rowCount).toBe(1);
  const page = await f.sam.request("GET", `${api}/choices?category=files&cursor=${cursor}`);
  expect(page.status).toBe(409);
  expect(JSON.stringify(page.body)).not.toContain("Boundary");
});
