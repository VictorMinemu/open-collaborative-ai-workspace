import { expect, it } from "vitest";
import { delivery, mailAccount, mailStack, reserveMail } from "../../testing-signin-mail";
import { createPermissionService } from "../organization";
import { pollMailbox } from "./mailboxes";

const setup = mailStack();
it("suppresses service events before ordinary mail delivery and preserves cursor order across redelivery", async () => {
  const f = setup(),
    { s, gm } = f;
  const account = await mailAccount(f);
  const core = s.stack.built.core;
  const poll = () =>
    pollMailbox(core, createPermissionService(core), {
      organizationId: s.orgA,
      mailboxId: account.mailboxId,
    });
  const events = async () =>
    (
      await s.su.query(
        "select subject from app.automation_events where mailbox_id=$1 order by created_at,id",
        [account.mailboxId],
      )
    ).rows;
  const held = await reserveMail(f, account);
  const event = delivery(held.correlation);
  const ordinary = async (subject: string) =>
    gm.sendMail({ to: event.to, from: "regular@example.test", subject, text: "Ordinary fixture delivery" });
  try {
    await ordinary("first");
    await gm.sendMail(event);
    const [verified] = await Promise.all([held.verify(), poll()]);
    expect(verified.body).toEqual({ status: "ready" });
    expect(await events()).toEqual([{ subject: "first" }]);
  } finally {
    held.socket.close();
  }
  await gm.sendMail(event);
  await ordinary("second");
  await poll();
  expect(await events()).toEqual([{ subject: "first" }, { subject: "second" }]);
  expect(Number((await account.row()).last_uid)).toBe(4);
  const late = await reserveMail(f, account);
  late.socket.close();
  await gm.sendMail(delivery(late.correlation));
  await poll();
  expect((await events()).length).toBe(2);
  expect(Number((await account.row()).last_uid)).toBe(5);
  const leak = await s.su.query(
    "select count(*)::int n from app.stream_events where payload::text like '%'||$1||'%'",
    [late.correlation],
  );
  expect(leak.rows[0].n).toBe(0);
});
