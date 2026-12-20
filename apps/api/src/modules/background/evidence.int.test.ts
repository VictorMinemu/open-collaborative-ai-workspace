import { randomUUID } from "node:crypto";
import { type CheckedReference, CriterionView, HelperStatus, MissionView } from "@ocw/contracts";
import { messageFileRefs, savedFiles } from "@ocw/db";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { verifyEvidence } from "./evidence";

const f = useBackground();
it("compares all mission, helper and criterion enum values against the migrated checks", async () => {
  const { s } = f.get();
  for (const [name, values] of [
    ["missions_state_ck", MissionView.shape.status.options],
    ["task_helpers_limits_ck", HelperStatus.options],
    ["background_evidence_refs_ck", CriterionView.shape.outcome.options],
  ] as const) {
    const [row] = (
      await s.su.query(
        "select pg_get_constraintdef(oid) as def from pg_constraint where connamespace='app'::regnamespace and conname=$1",
        [name],
      )
    ).rows;
    const actual = Array.from(
      new Set(Array.from(String(row.def).matchAll(/'([a-z_]+)'::text/g), (m) => m[1])),
    ).sort();
    expect(actual, name).toEqual([...values].sort());
  }
});
it("checks a quotation against the exact live turn and refuses an invented URL or another event's S1", async () => {
  const { s, core, webPage } = f.get();
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}/capabilities`, { internet: true }) as Promise<Res>,
  );
  const ev = await s.turnOf(s.sam, s.samDm);
  const read = await ok(s.cell("/web/read", { agentId: s.scoutId, eventId: ev.eventId, targets: [webPage] }));
  expect(read.pages[0]).toMatchObject({ sourceId: "S1", outcome: "read" });
  const actor = { organizationId: s.orgA, userId: s.samId };
  const ref = {
    kind: "web",
    id: ev.eventId as string,
    version: "S1",
    quote: "The handbook covers the release checklist",
  } as const;
  const check = (item: unknown, eventId = ev.eventId, as = actor) =>
    core.db.withTenant(as, (tx) =>
      verifyEvidence(
        tx,
        { core, perms: createPermissionService(core) },
        { agentId: s.scoutId, conversationId: s.samDm, eventId },
        [item],
      ),
    );
  expect(await check(ref)).toMatchObject([
    { link: { kind: "web", id: ev.eventId, sourceId: "S1", quote: expect.any(String) } },
  ]);
  expect(await check({ ...ref, quote: "A sentence the handbook never said" })).toBeNull();
  expect(await check({ ...ref, url: webPage })).toBeNull();
  expect(await check(ref, randomUUID())).toBeNull();
  expect(await check({ ...ref, id: randomUUID() })).toBeNull();
  expect(await check(ref, ev.eventId, { organizationId: s.orgB, userId: s.eveId })).toBeNull();
});
it("uses the live owner resolver for a specific saved file linked to a message, with no private evidence in shared channels", async () => {
  const { s, core, channelId } = f.get();
  const actor = { organizationId: s.orgA, userId: s.samId };
  const ev = await s.turnOf(s.sam, s.samDm);
  const file = await core.db.withTenant(actor, async (tx) => {
    const [created] = await tx
      .insert(savedFiles)
      .values({
        organizationId: s.orgA,
        ownerUserId: s.samId,
        name: "Private note",
        objectKey: randomUUID(),
        sizeBytes: 5,
        contentType: "text/plain",
        sha256: "a".repeat(64),
      })
      .returning();
    if (!created) throw new Error("No file");
    await tx.insert(messageFileRefs).values({
      organizationId: s.orgA,
      messageId: ev.message.id,
      conversationId: s.samDm,
      root: "saved",
      savedFileId: created.id,
      attachmentId: randomUUID(),
      createdBy: s.samId,
      name: created.name,
    });
    return created;
  });
  const ref: CheckedReference = { kind: "file", id: file.id, version: "1" };
  const check = (id: string, as = actor) =>
    core.db.withTenant(as, (tx) =>
      verifyEvidence(
        tx,
        { core, perms: createPermissionService(core) },
        { agentId: s.scoutId, conversationId: id },
        [ref],
      ),
    );
  expect(await check(s.samDm)).toMatchObject([{ link: { kind: "file", id: file.id, root: "saved" } }]);
  expect(await check(channelId)).toBeNull();
  expect(await check(s.samDm, { ...actor, userId: s.victorId })).toBeNull();
  await s.su.query("update app.saved_files set version=2 where id=$1", [file.id]);
  expect(await check(s.samDm)).toBeNull();
});
