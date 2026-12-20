import { randomUUID } from "node:crypto";
import { FollowUpSources } from "@ocw/contracts";
import { backgroundFailures, followUpRevisions, followUps } from "@ocw/db";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { claimOccurrence, queueOccurrence } from "./occurrences";
import { resolveSource, reviewSource } from "./sources";

const f = useBackground();
it("paginates only live source IDs and checks the exact revision at each read", async () => {
  const { s, core, feed, personal, cardId } = f.get();
  const agentId = (
    await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Iris" }) as Promise<Res>)
  ).agent.id as string;
  const path = `/api/v1/background/${agentId}/sources`;
  const page = async (after?: string) =>
    FollowUpSources.parse(
      await ok(s.victor.request("GET", `${path}?limit=1${after ? `&cursor=${after}` : ""}`) as Promise<Res>),
    );
  const first = await page();
  expect(first.nextCursor).toBeTruthy();
  const second = await page(first.nextCursor ?? undefined);
  expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items].map((i) => i.id).sort()).toEqual([feed.id, cardId].sort());
  for (const who of [s.sam, s.eve]) expect((await who.request("GET", path)).status).toBe(404);
  expect((await s.victor.request("GET", `${path}?password=x`)).status).toBe(400);
  const scoped = FollowUpSources.parse(
    await ok(s.sam.request("GET", `/api/v1/background/${personal}/sources`) as Promise<Res>),
  );
  expect(scoped.items.map((i) => i.id)).toEqual([cardId]);
  expect(scoped.privateReviewAvailable).toBe(false);
  expect(scoped.canSetUpFeed).toEqual(false);
  const actor = { organizationId: s.orgA, userId: s.victorId };
  const resolve = (version?: string) =>
    core.db.withTenant(actor, (tx) =>
      resolveSource(
        tx,
        { core, perms: createPermissionService(core) },
        agentId,
        { kind: "board", id: cardId },
        { version },
      ),
    );
  const card = await resolve();
  expect(card?.reference).toEqual({ kind: "board", id: cardId, version: "1" });
  expect(await resolve(randomUUID())).toBeNull();
  await s.su.query("update app.board_cards set version=version+1 where message_id=$1", [cardId]);
  expect(await resolve("1")).toBeNull();
  expect((await resolve())?.reference?.version).toBe("2");
  const sam = { organizationId: s.orgA, userId: s.samId };
  const deps = { core, perms: createPermissionService(core) };
  const now = new Date();
  const lease = await core.db.withTenant(sam, async (tx) => {
    const [agreement] = await tx
      .insert(followUps)
      .values({
        ...sam,
        agentId: personal,
        conversationId: f.get().dm,
        status: "active",
        sourceKind: "board",
        sourceId: cardId,
        confirmedAt: now.toISOString(),
      })
      .returning();
    if (!agreement) throw new Error("Missing agreement");
    await tx.insert(followUpRevisions).values({
      ...sam,
      agentId: personal,
      followUpId: agreement.id,
      revision: 1,
      actionHash: "a".repeat(64),
      terms: {
        objective: "Watch one board",
        source: { kind: "board", id: cardId },
        criteria: [{ id: randomUUID(), label: "Done", test: "card_done" }],
        actions: ["read", "compare", "record"],
        reviewDays: 1,
        reminderDays: null,
        timeZone: "UTC",
        assessment: "deterministic",
        requiresApproval: ["close"],
      },
    });
    const review = await queueOccurrence(
      tx,
      core,
      {
        agentId: personal,
        followUpId: agreement.id,
        revision: 1,
        cause: "calendar",
        scheduledAt: now,
        slot: "check",
      },
      now,
    );
    if (!review) throw new Error("Missing occurrence");
    return claimOccurrence(tx, review.id, now);
  });
  if (!lease) throw new Error("No lease");
  await s.su.query("update app.messages set deleted_at=now(),body='' where id=$1", [cardId]);
  await core.db.withTenant(sam, async (tx) => {
    expect(await reviewSource(tx, deps, lease, now)).toBeNull();
    expect(await reviewSource(tx, deps, lease, now)).toBeNull();
    expect(await tx.select().from(backgroundFailures)).toMatchObject([
      { cause: "source_unavailable", occurrenceId: lease.id },
    ]);
  });
});
