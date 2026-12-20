import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { claimOccurrence, completeOccurrence } from "./occurrences";
import { queueFollowUp, sourceEvent } from "./source-events";

const f = useBackground();
it("coalesces a due check, a pulse and the same card, retaining one later cursor and independent reminders", async () => {
  const { s, core, personal, boardId, cardId } = f.get();
  const deps = { core, perms: createPermissionService(core) },
    owner = { organizationId: s.orgA, userId: s.samId, agentId: personal };
  const client = followClient(s.sam, personal);
  const row = await client.apply(await client.create(followTerms({ kind: "board", id: cardId })), "confirm");
  const event = () =>
    sourceEvent(deps, { organizationId: s.orgA, kind: "board", messageId: cardId }, new Date());
  const state = async () =>
    (await s.su.query("select pending_cursor from app.follow_ups where id=$1", [row.id])).rows[0];
  const reviews = async () =>
    (
      await s.su.query(
        "select id,source_version from app.background_occurrences where follow_up_id=$1 order by id",
        [row.id],
      )
    ).rows;
  const change = async (expectedVersion: number) =>
    ok(
      s.sam.request("PATCH", `/api/v1/boards/${boardId}/cards/${cardId}`, {
        title: `Change ${expectedVersion}`,
        expectedVersion,
      }) as Promise<Res>,
    );
  await event();
  expect(await reviews()).toEqual([]);
  await change(1);
  await s.su.query("update app.follow_ups set next_review_at=now()-interval '1 minute' where id=$1", [
    row.id,
  ]);
  const scheduled = () =>
    core.db.withTenant(owner, (tx) => queueFollowUp(tx, deps, row.id, new Date(), { kind: "calendar" }));
  await Promise.all([
    event(),
    event(),
    scheduled(),
    core.db.withTenant(owner, (tx) =>
      queueFollowUp(tx, deps, row.id, new Date(), { kind: "pulse", pulseId: randomUUID() }),
    ),
  ]);
  const rows = await reviews();
  expect(rows).toHaveLength(1);
  expect(rows[0].source_version).toBe("2");
  expect((await state()).pending_cursor).toBeNull();
  const lease = await core.db.withTenant(owner, (tx) => claimOccurrence(tx, rows[0].id, new Date()));
  if (!lease) throw new Error("Missing lease");
  await change(2);
  await event();
  await change(3);
  await event();
  expect((await state()).pending_cursor).toBe("4");
  await core.db.withTenant(owner, (tx) => completeOccurrence(tx, lease, "checked", new Date()));
  await scheduled();
  await event();
  expect((await reviews()).map((x) => x.source_version)).toEqual(["2", "4"]);
  expect((await client.detail(row.id)).nextReminderAt).toEqual(row.nextReminderAt);
  await client.apply(await client.detail(row.id), "stop");
  await change(4);
  await event();
  expect(await reviews()).toHaveLength(2);
});
