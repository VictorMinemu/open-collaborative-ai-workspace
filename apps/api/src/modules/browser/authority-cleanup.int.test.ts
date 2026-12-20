import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { JOB_QUEUES } from "../../lib/jobs";
import { saveProfile } from "../../testing-profiles";
import { deliverPrivateClose, runPrivateClose } from "./private-close";
import { approvedShared, heldFixture, privateStack, proceed } from "./private-testing";

const setup = privateStack();
it("persists only the closed page ID, fences access before worker delivery and settles one idempotent physical close", async () => {
  const live = setup();
  const { s } = live;
  const { core, sandbox } = s.stack.built;
  const profile = await saveProfile(
    s.victor,
    { ...approvedShared(), kind: "shared", recipientIds: [s.samId] },
    "correct-horse-battery",
  );
  const { operation, socket } = await heldFixture(live, profile);
  try {
    expect((await proceed(live, operation)).body?.status).toBe("ready");
    const { contextId } = operation;
    const { agent_id: agentId } = (
      await s.su.query("select agent_id from app.browser_contexts where id=$1", [contextId])
    ).rows[0];
    const data = { organizationId: s.orgA, contextId, agentId };
    expect(JOB_QUEUES["signin.close"].safeParse({ ...data, username: "not allowed" }).success).toBe(false);
    await expect(
      core.db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
        await deliverPrivateClose(tx, core, null, { id: contextId, agentId });
        throw Error("Rollback");
      }),
    ).rejects.toThrow("Rollback");
    const queue = async () =>
      (await s.su.query("select data from pgboss.job where name='signin.close'")).rows.map((r) => r.data);
    expect(await queue()).toEqual([]);
    const pending = async () =>
      (
        await s.su.query(
          "select private_close_pending as pending,closed_at is not null as closed from app.browser_contexts where id=$1",
          [contextId],
        )
      ).rows[0];
    const before = s.sandboxd.stats().calls.contextClose ?? 0;
    await core.db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
      await tx.execute(
        sql`update app.browser_contexts set closed_at=now(),state='ended',end_reason='access_lost',private_close_pending=true,controller_user_id=null,lease_input=false,lease_expires_at=null,held_until=null,paused_for=null where id=${contextId}`,
      );
      for (let n = 0; n < 2; n++) await deliverPrivateClose(tx, core, null, { id: contextId, agentId });
    });
    expect(await pending()).toEqual({ pending: true, closed: true });
    expect(await queue()).toEqual([data]);
    await runPrivateClose(core, sandbox.client, { ...data, organizationId: s.orgB }, false);
    await runPrivateClose(core, sandbox.client, { ...data, agentId: randomUUID() }, false);
    expect(s.sandboxd.stats().calls.contextClose ?? 0).toBe(before);
    await expect(runPrivateClose(core, null, data, false)).rejects.toThrow("Browser close unavailable");
    expect(await pending()).toEqual({ pending: true, closed: true });
    expect(await core.jobs.drain("signin.close")).toBe(1);
    await runPrivateClose(core, sandbox.client, data, false);
    expect(await pending()).toEqual({ pending: false, closed: true });
    expect(s.sandboxd.stats().calls.contextClose).toBe(before + 1);
  } finally {
    socket.close();
  }
});
