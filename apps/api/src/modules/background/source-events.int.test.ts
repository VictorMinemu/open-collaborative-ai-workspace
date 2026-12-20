import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { sourceEvent } from "./source-events";

const f = useBackground();
it("only a post-consent live event can select an owner, and retries or paused work do not wake it", async () => {
  const { s, core, feed } = f.get();
  const deps = { core, perms: createPermissionService(core) };
  const id = String(
    (await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Iris" }) as Promise<Res>)).agent
      .id,
  );
  const client = followClient(s.victor, id);
  const receive = async () => {
    await feed.send();
    await core.jobs.drain("automation.inbound");
    const eventId = (
      await s.su.query(
        "select id from app.automation_events where result='accepted' and message_id is not null order by received_at desc,id desc limit 1",
      )
    ).rows[0].id;
    return (organizationId = s.orgA) =>
      sourceEvent(deps, { organizationId, kind: "event", eventId }, new Date());
  };
  const old = await receive();
  const draft = await client.create(followTerms({ kind: "webhook", id: feed.id }));
  const row = await client.apply(draft, "confirm");
  const count = async () =>
    (await s.su.query("select id from app.background_occurrences where follow_up_id=$1", [row.id])).rowCount;
  await old();
  const fresh = await receive();
  await fresh(s.orgB);
  await old();
  expect(await count()).toBe(0);
  await Promise.all([fresh(), fresh()]);
  expect(await count()).toBe(1);
  const paused = await client.apply(await client.detail(row.id), "pause");
  await (await receive())();
  expect(await count()).toBe(1);
  expect(paused.status).toBe("paused");
});
