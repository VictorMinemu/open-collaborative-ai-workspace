import { pulseEnrollments as E, backgroundOccurrences as Q } from "@ocw/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { createPermissionService } from "../organization";
import { runPulse } from "./pulse-worker";
import { preparePulse } from "./testing-pulse";

const f = useBackground({ bounded: true });
it("checks accepted work exactly once without chat effects, unsupported costs or another person's wake", async () => {
  const p = await preparePulse(f, { daily: 0, at: "2027-01-04T09:00:00Z" });
  const { s, core, ctx, lease, now, count, agentId } = p;
  const deps = { core, perms: createPermissionService(core) },
    actor = { ...ctx, agentId };
  const client = followClient(s.sam, agentId);
  const terms = { ...followTerms({ kind: "date", date: "2027-01-03" }), reviewDays: 365, reminderDays: 365 };
  terms.criteria[0]!.test = "date_reached";
  const active = await client.apply(await client.create(terms), "confirm");
  await client.create(terms);
  const silent = async () =>
    (
      await s.su.query(
        "select (select count(*) from app.messages) as messages,(select count(*) from app.conversations) as conversations,(select count(*) from app.notices) as notices,(select count(*) from app.agent_turns) as turns,(select count(*) from app.stream_events) as events",
      )
    ).rows;
  const before = await silent();
  await runPulse(deps, { ...actor, userId: s.alexId }, lease, now);
  await runPulse(deps, { ...actor, organizationId: s.orgB, userId: s.eveId }, lease, now);
  await Promise.all([runPulse(deps, actor, lease, now), runPulse(deps, actor, lease, now)]);
  const [occurrences, enrollment] = await core.db.withTenant(
    ctx,
    async (tx) =>
      [await tx.select().from(Q), await tx.select().from(E).where(eq(E.agentId, agentId))] as const,
  );
  expect(occurrences.filter((o) => o.followUpId)).toMatchObject([{ followUpId: active.id, cause: "pulse" }]);
  expect(enrollment[0]?.lastResult).toBe("checked");
  expect(await silent()).toEqual(before);
  expect(await count()).toBe(0);
});
