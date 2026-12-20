import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { registerFollowMailbox } from "../../testing-follow-ups";

const f = useBackground({ mail: true });
it("queues only committed verified mail and webhook IDs, once, without delivery content", async () => {
  const { s, core, feed } = f.get();
  const jobs = async () =>
    (
      await s.su.query("select data from pgboss.job where name='background.source' and data->>'kind'='event'")
    ).rows.map((x) => x.data);
  await feed.send({ tamper: true });
  await core.jobs.drain("automation.inbound");
  expect(await jobs()).toEqual([]);
  const id = randomUUID();
  await feed.send({ id });
  await feed.send({ id });
  const inbox = await registerFollowMailbox(f.get());
  await inbox.mail.sendMail({
    from: "deliveries@example.test",
    to: inbox.user.address,
    subject: "Synthetic receipt",
    text: "Ready for follow-up",
    messageId: "<shipment@example.test>",
  });
  await s.su.query("update app.mailboxes set next_poll_at=now()-interval '1 second' where id=$1", [
    inbox.mailboxId,
  ]);
  await inbox.poll();
  await inbox.poll();
  await core.jobs.drain("automation.inbound", { max: 20 });
  const events = (
    await s.su.query(
      "select id,source from app.automation_events where result='accepted' and message_id is not null",
    )
  ).rows;
  expect(events.map((e) => e.source).sort()).toEqual(["mail", "webhook"]);
  expect(await jobs()).toHaveLength(2);
  for (const event of events)
    expect(await jobs()).toContainEqual({ organizationId: s.orgA, kind: "event", eventId: event.id });
});
