import { pulseEnrollments, pulseReservations } from "@ocw/db";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { createPermissionService } from "../organization";
import { runPulse } from "./pulse-worker";
import { preparePulse } from "./testing-pulse";

const f = useBackground({ bounded: true });
it("meters one generation only for an explicitly private new fact and settles the actual generation", async () => {
  const { s, core, agentId, ctx, lease, now, count } = await preparePulse(f, { at: "2027-01-04T09:00:00Z" });
  const actor = { ...ctx, agentId },
    deps = { core, perms: createPermissionService(core) };
  const client = followClient(s.sam, agentId);
  for (let n = 0; n < 2; n++)
    await client.apply(
      await client.create({
        ...followTerms({ kind: "date", date: "2027-01-02" }),
        reviewDays: 365,
        reminderDays: 365,
        assessment: "private",
      }),
      "confirm",
    );
  await runPulse(deps, actor, lease, now);
  await runPulse(deps, actor, lease, now);
  expect(await count()).toBe(1);
  await core.db.withTenant(ctx, async (tx) => {
    const holds = await tx.select().from(pulseReservations);
    expect(holds).toMatchObject([{ generationId: lease.eventId, state: "settled" }]);
    expect(holds[0]?.chargedMicros).toBeGreaterThan(0);
    expect((await tx.select().from(pulseEnrollments))[0]?.lastResult).toBe("needs_review");
  });
});
