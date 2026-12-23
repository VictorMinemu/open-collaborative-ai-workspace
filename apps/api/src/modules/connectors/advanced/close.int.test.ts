import { randomUUID } from "node:crypto";
import { agentTurns, connectRequests } from "@ocw/db";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type AdvancedStack,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../../testing-advanced";
import { ok } from "../../../testing-connectors";
import { createAdvancedJobs } from "./jobs";
import { requestSummary } from "./key-routes";
import { ensureAdvancedRequest } from "./requests";
import { ensureProviderServer } from "./servers";

let s: AdvancedStack;
let agentId: string, conversationId: string;
beforeAll(async () => {
  s = await startAdvancedStack();
  const bot = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
  agentId = bot.agent.id;
  conversationId = bot.dmId;
  await s.su.query("update app.agents set status='ready' where id=$1", [agentId]);
});
afterAll(async () => s?.stop());
const ask = async (userId: string, toolkit: string) => {
  const core = s.stack.built.core;
  return core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
    ensureAdvancedRequest(core, tx, { organizationId: s.orgA, userId, toolkit, connectRequestId: null }),
  );
};
async function waitWithCard(toolkit: string) {
  const { core } = s.stack.built;
  const organizationId = s.orgA,
    userId = s.samId;
  return core.db.withTenant({ organizationId, userId }, async (tx) => {
    const serverId = await ensureProviderServer(tx, core, { toolkit, name: toolkit, actorUserId: userId });
    const id = randomUUID(),
      eventId = randomUUID();
    const { messageId } = await core.chatAgent.postAgentMessageIn(tx, {
      agentId,
      conversationId,
      threadRootId: null,
      body: "Waiting",
      idempotencyKey: `fixture:${id}`,
      onBehalfOfUserId: userId,
      cardPlatformOwned: true,
      card: {
        title: "Waiting",
        kind: "connect",
        summary: "Waiting",
        status: "pending",
        fields: [],
        actions: [],
      },
    });

    await tx.insert(agentTurns).values({
      organizationId,
      eventId,
      agentId,
      userId,
      conversationId,
      conversationKind: "dm",
      messageId,
    });
    await tx.insert(connectRequests).values({
      id,
      organizationId,
      serverId,
      askerUserId: userId,
      agentId,
      turnEventId: eventId,
      conversationId,
      intent: "connect",
      station: 4,
      widget: "waiting_admin",
      state: "idle",
      service: toolkit,
      cardMessageId: messageId,
      wayIn: "advanced",
      actionHash: "a".repeat(64),
    });
    const result = await ensureAdvancedRequest(core, tx, {
      organizationId,
      userId,
      toolkit,
      connectRequestId: id,
    });
    const read = async () =>
      (
        await s.su.query(
          "select r.state,r.widget,r.action_hash,c.version from app.connect_requests r join app.message_cards c on c.message_id=r.card_message_id where r.id=$1",
          [id],
        )
      ).rows[0];
    return { ...result, read, id, messageId };
  });
}

it("cancel only withdraws the owner's card and repeat cancellation does not write another audit", async () => {
  const first = await waitWithCard("gmail");
  const wait = await waitWithCard("gmail");
  const other = await waitWithCard("slack");
  expect(wait.waiterId).toBe(first.waiterId);
  const cancel = (who: typeof s.sam, card = wait) =>
    who.request("POST", `/api/v1/connectors/advanced/waiters/${card.waiterId}/cancel`, {
      requestId: card.id,
    });
  for (const who of [s.eve, s.victor, s.alex]) expect((await cancel(who)).status).toBe(404);
  expect((await cancel(s.sam, first)).status).toBe(409);
  expect(await wait.read()).toMatchObject({ state: "idle", version: 1 });
  for (let i = 0; i < 2; i++) expect((await cancel(s.sam)).status).toBe(204);
  expect(await wait.read()).toMatchObject({ state: "cancelled", version: 2 });
  expect(
    (
      await s.su.query(
        "select * from app.audit_events where action='connector.advanced_cancelled' and resource_id=$1",
        [wait.waiterId],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (await s.su.query("select status from app.advanced_connection_waiters where id=$1", [other.waiterId]))
      .rows,
  ).toEqual([{ status: "waiting" }]);
  const reopened = await waitWithCard("gmail");
  expect(reopened.waiterId).toBe(wait.waiterId);
  expect((await cancel(s.sam, wait)).status).toBe(409);
  expect(await reopened.read()).toMatchObject({ state: "idle", version: 1 });
  expect((await cancel(s.sam, reopened)).status).toBe(204);
  expect((await cancel(s.sam, other)).status).toBe(204);
  expect(
    (
      await s.su.query("select closed_reason from app.advanced_connection_requests where id=$1", [
        wait.requestId,
      ])
    ).rows,
  ).toEqual([{ closed_reason: "no_waiters" }]);
});

it("expiry closes empty requests and expires each wait just once", async () => {
  const { requestId, read } = await waitWithCard("gmail");
  const jobs = createAdvancedJobs(s.stack.built.core);
  const future = new Date(Date.now() + 15 * 86400000);
  await jobs.expire(future);
  await jobs.expire(future);
  expect(await read()).toMatchObject({ state: "expired", version: 2 });
  expect(
    (
      await s.su.query("select status,closed_reason from app.advanced_connection_requests where id=$1", [
        requestId,
      ])
    ).rows,
  ).toEqual([{ status: "closed", closed_reason: "no_waiters" }]);
  expect(
    (await s.su.query("select status from app.advanced_connection_waiters where request_id=$1", [requestId]))
      .rows,
  ).toContainEqual({ status: "expired" });
});
it("expiry continues across organizations and a retry repairs a failed card update", async () => {
  const { core } = s.stack.built;
  const first = await waitWithCard("slack");
  const second = await core.db.withTenant({ organizationId: s.orgB, userId: s.eveId }, (tx) =>
    ensureAdvancedRequest(core, tx, {
      organizationId: s.orgB,
      userId: s.eveId,
      toolkit: "gmail",
      connectRequestId: null,
    }),
  );
  const bridge = core.chatAgent.connectCards();
  if (!bridge) throw new Error("missing provider");
  const fail = vi.spyOn(bridge, "wakeAdvanced").mockRejectedValueOnce(new Error("failed update"));
  const future = new Date(Date.now() + 15 * 86400000);
  const jobs = createAdvancedJobs(core);
  try {
    await expect(jobs.expire(future)).rejects.toThrow(/expiry failed/);
    expect(
      (
        await s.su.query("select closed_reason from app.advanced_connection_requests where id=$1", [
          second.requestId,
        ])
      ).rows,
    ).toEqual([{ closed_reason: "no_waiters" }]);
    expect(await first.read()).toMatchObject({ state: "idle" });
    await jobs.expire(future);
    expect(await first.read()).toMatchObject({ state: "expired", version: 2 });
  } finally {
    fail.mockRestore();
  }
});

it("concurrent saves close once and enqueue exactly one wake per live waiter", async () => {
  await s.su.query("update app.org_members set role='admin' where user_id=$1", [s.alexId]);
  const actor = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  await s.su.query("update app.agents set status='ready' where id=$1", [actor.agent.id]);
  const first = await waitWithCard("gmail");
  const current = await waitWithCard("gmail");
  expect(first.waiterId).toBe(current.waiterId);
  const { requestId } = current;
  const cancelled = await waitWithCard("slack");
  const tasks = createAdvancedJobs(s.stack.built.core);
  await tasks.notifyAdmins({ requestId, organizationId: s.orgA });
  const results = await Promise.all([
    saveComposioKey(s, FAKE_COMPOSIO_KEY),
    saveComposioKey(s, FAKE_COMPOSIO_KEY, s.alex),
  ]);
  for (const r of results) await ok(r);
  const [closed] = (
    await s.su.query("select closed_reason,closed_by from app.advanced_connection_requests where id=$1", [
      requestId,
    ])
  ).rows;
  expect(closed.closed_reason).toBe("key_saved");
  expect([s.victorId, s.alexId]).toContain(closed.closed_by);
  await tasks.notifyAdmins({ requestId, organizationId: s.orgA });
  await tasks.notifyAdmins({ requestId, organizationId: s.orgA });
  expect(
    (
      await s.su.query(
        "select c.status,c.version from app.advanced_connection_admin_cards a join app.message_cards c on a.message_id=c.message_id where request_id=$1",
        [requestId],
      )
    ).rows,
  ).toEqual([{ status: "succeeded", version: 2 }]);
  const jobs = (await s.su.query("select data from pgboss.job where name='advanced_connection.wake'")).rows;
  expect(jobs).toHaveLength(2);
  for (const j of jobs)
    expect(j.data).toEqual({ organizationId: s.orgA, userId: s.samId, waiterId: expect.any(String) });
  const wake = (waiterId: string) => tasks.wake({ organizationId: s.orgA, userId: s.samId, waiterId });
  await s.su.query("update app.notifications set read_at=now() where message_id=$1", [current.messageId]);
  await wake(current.waiterId);
  await wake(current.waiterId);
  expect(await first.read()).toMatchObject({ state: "cancelled" });
  expect(await current.read()).toMatchObject({
    state: "idle",
    widget: "sign_in",
    version: 2,
    action_hash: "a".repeat(64),
  });
  expect(
    (
      await s.su.query("select * from app.notifications where message_id=$1 and kind='card_updated'", [
        current.messageId,
      ])
    ).rowCount,
  ).toBe(1);
  await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.samId]);
  try {
    await wake(cancelled.waiterId);
    const final = await s.stack.built.core.db.withTenant(
      { organizationId: s.orgA, userId: s.victorId },
      (tx) => requestSummary(tx, requestId),
    );
    expect(final).toMatchObject({ waiting_count: 0, user_ids: [s.samId], toolkits: ["gmail"] });
    expect(await cancelled.read()).toMatchObject({ state: "cancelled", version: 2, action_hash: null });
  } finally {
    await s.su.query("update app.org_members set deactivated_at=null where user_id=$1", [s.samId]);
  }
});
it("reactivating after an interrupted wake updates and notifies the original card once", async () => {
  const disable = () => ok(s.victor.request("DELETE", "/api/v1/connectors/advanced"), 204);
  await disable();
  const card = await waitWithCard("gmail");
  const jobs = createAdvancedJobs(s.stack.built.core);
  const wake = () => jobs.wake({ organizationId: s.orgA, userId: s.samId, waiterId: card.waiterId });
  await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
  await disable();
  await wake();
  expect(await card.read()).toMatchObject({ widget: "waiting_admin", version: 1 });
  await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
  expect(
    (
      await s.su.query(
        "select data from pgboss.job where name='advanced_connection.wake' and data->>'waiterId'=$1",
        [card.waiterId],
      )
    ).rowCount,
  ).toBe(2);
  await s.su.query("update app.notifications set read_at=now() where message_id=$1", [card.messageId]);
  await wake();
  await wake();
  expect(await card.read()).toMatchObject({ widget: "sign_in", version: 2 });
  expect(
    (
      await s.su.query("select * from app.notifications where message_id=$1 and kind='card_updated'", [
        card.messageId,
      ])
    ).rowCount,
  ).toBe(1);
});

it("wake as another user never changes a wait, even with its id", async () => {
  const { waiterId } = await ask(s.samId, `app_${randomUUID().slice(0, 8)}`);
  const jobs = createAdvancedJobs(s.stack.built.core);
  await jobs.wake({ organizationId: s.orgA, userId: s.alexId, waiterId });
  expect(
    (await s.su.query("select status from app.advanced_connection_waiters where id=$1", [waiterId])).rows,
  ).toEqual([{ status: "waiting" }]);
});
