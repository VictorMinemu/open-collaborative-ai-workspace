import { expect, it } from "vitest";
import { lockLease } from "./leases";
import { commitTelegramUpdates, pollPolicy, telegramFault } from "./telegram-poll";
import { messagingTest, seedLink } from "./testing";

const get = messagingTest();
it("resets a long-idle offset, processes BAJA and records uncertain history before considering work", async () => {
  const s = get(),
    l = await seedLink(s, "telegram");
  await s.su.query(
    "update app.messaging_links set last_poll=now()-interval '30 hours',last_update=now()-interval '8 days',next_update=1000 where id=$1",
    [l.linkId],
  );
  expect(await s.core.db.withTenant(l, async (tx) => pollPolicy(await lockLease(tx, l)))).toMatchObject({
    offset: null,
    gap: true,
    draining: true,
  });
  await commitTelegramUpdates(s.core, l, [
    {
      update_id: 25,
      message: {
        message_id: 21,
        from: { id: 5678, is_bot: false },
        chat: { type: "private", id: 5678 },
        text: " BAJA ",
        date: Math.floor(Date.now() / 1000),
      },
    },
  ]);
  expect((await s.su.query("select suppressed from app.messaging_threads")).rows).toEqual([
    { suppressed: true },
  ]);
  expect(
    (await s.su.query("select reason,automatic,drained,next_update from app.messaging_links")).rows,
  ).toEqual([{ reason: "history_gap", automatic: false, drained: false, next_update: "26" }]);
});
it("backs off only safe polls and fences invalid or competing readers", async () => {
  const s = get();
  for (const reason of ["poll_conflict", "invalid_token"] as const) {
    const lease = await seedLink(s, "telegram");
    const retry = await telegramFault(s.core, lease, { reason: "rate_limit", retryAfter: 12 });
    expect(retry).toBe(12000);
    expect(await telegramFault(s.core, lease, { reason })).toBeNull();
    await expect(s.core.db.withTenant(lease, (tx) => lockLease(tx, lease))).rejects.toThrow();
  }
});
