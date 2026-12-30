import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient } from "../../testing-follow-ups";
import { createPermissionService } from "../organization";
import { followUpsArea } from "./follow-up-chat";
import { reviewOccurrence } from "./review";
import { queueFollowUp } from "./source-events";

const f = useBackground();

/** ADR-0184: what the chat starts must reach the person on its day, or saying "I will tell you" would be a lie. */
it("a follow-up started in the chat tells its person once, on its day, and waits for them", async () => {
  const { s, core, personal } = f.get();
  const actor = { organizationId: s.orgA, userId: s.samId, agentId: personal };
  const deps = { core, perms: createPermissionService(core) };
  const area = followUpsArea(deps);
  await s.su.query(
    "insert into app.person_preferences (organization_id, user_id, time_zone) values ($1, $2, 'Europe/Madrid') on conflict (organization_id, user_id) do update set time_zone = excluded.time_zone",
    [s.orgA, s.samId],
  );
  const date = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  await core.db.withTenant(actor, (tx) =>
    area.apply(
      tx,
      s.samId,
      [{ op: "follow_ups.create", id: null, values: { what: "The parcel arrived", date } }],
      personal,
    ),
  );
  const client = followClient(s.sam, personal);
  const [{ id }] = (await s.su.query("select id from app.follow_ups where user_id = $1", [s.samId])).rows as [
    { id: string },
  ];
  const look = async (now: Date) => {
    const job = await core.db.withTenant(actor, (tx) =>
      queueFollowUp(tx, deps, id, now, { kind: "calendar" }),
    );
    if (job) await reviewOccurrence(deps, actor, job.id, now);
  };
  const notices = async () =>
    (await s.su.query("select id from app.notices where kind = 'follow_up.due' and link_ref_id = $1", [id]))
      .rowCount;
  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000 + 60_000);
  await look(inDays(1));
  expect(await notices()).toBe(0);
  expect((await client.detail(id)).status).toBe("active");
  await look(inDays(6));
  expect(await notices()).toBe(1);
  expect((await client.detail(id)).status).toBe("ready");
  await look(inDays(7));
  expect(await notices()).toBe(1);
});
