import { afterAll, beforeAll, expect, it } from "vitest";
import { type AdvancedStack, startAdvancedStack } from "../../../testing-advanced";
import { join, ok } from "../../../testing-connectors";
import { createAdvancedInbox } from "./inbox";
import { createAdvancedJobs } from "./jobs";
import { ensureAdvancedRequest } from "./requests";

let s: AdvancedStack;
beforeAll(async () => {
  s = await startAdvancedStack();
  const atlas = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  await s.su.query("update app.agents set status='ready' where id=$1", [atlas.agent.id]);
  await s.su.query("update app.org_members set role='admin' where user_id=$1", [s.alexId]);
});
afterAll(async () => s?.stop());

const ask = (userId: string, toolkit = "gmail", organizationId = s.orgA) => {
  const core = s.stack.built.core;
  return core.db.withTenant({ organizationId, userId }, (tx) =>
    ensureAdvancedRequest(core, tx, { organizationId, userId, toolkit, connectRequestId: null }),
  );
};
const inbox = (userId: string, organizationId = s.orgA) => {
  const core = s.stack.built.core;
  return core.db.withTenant({ organizationId, userId }, (tx) =>
    createAdvancedInbox(core).pendingFor(tx, userId),
  );
};

it("ensureAdvancedRequest coalesces ten concurrent asks, limits each person, reuses links and isolates tenants", async () => {
  const users = [s.samId, s.alexId];
  for (let i = 0; i < 8; i++) users.push((await join(s, `member${i}@example.test`, `Member ${i}`))[1]);
  const rows = await Promise.all(users.map((id) => ask(id)));
  expect(new Set(rows.map((r) => r.requestId)).size).toBe(1);
  expect(rows.filter((r) => r.created)).toHaveLength(1);
  expect((await ask(s.samId)).waiterId).toBe(rows[0]?.waiterId);
  expect((await ask(s.eveId, "gmail", s.orgB)).requestId).not.toBe(rows[0]?.requestId);
  for (let i = 1; i < 5; i++) await ask(s.samId, `service_${i}`);
  await expect(ask(s.samId, "sixth")).rejects.toMatchObject({ code: "advanced_waiting_limit" });
  const jobs = (
    await s.su.query(
      "select data from pgboss.job where name='advanced_connection.notify_admins' and data->>'organizationId'=$1",
      [s.orgA],
    )
  ).rows;
  expect(jobs).toHaveLength(14);
  for (const job of jobs) expect(job.data).toEqual({ organizationId: s.orgA, requestId: rows[0]?.requestId });
});

it("notify_admins posts one private platform card, with a Settings notice when there is no live agent", async () => {
  const { requestId } = await ask(s.samId);
  const notify = () =>
    createAdvancedJobs(s.stack.built.core).notifyAdmins({ organizationId: s.orgA, requestId });
  await Promise.all([notify(), notify()]);
  const cards = (
    await s.su.query(
      "select a.admin_user_id,c.platform_owned,c.version from app.advanced_connection_admin_cards a join app.message_cards c on a.message_id=c.message_id where request_id=$1",
      [requestId],
    )
  ).rows;
  expect(cards).toEqual([{ admin_user_id: s.victorId, platform_owned: true, version: 2 }]);
  const notices = (
    await s.su.query(
      "select user_id,link_kind from app.notices where kind='connections.advanced_requested' and organization_id=$1",
      [s.orgA],
    )
  ).rows;
  expect(notices).toHaveLength(2);
  expect(notices).toEqual(
    expect.arrayContaining([
      { user_id: s.victorId, link_kind: "message" },
      { user_id: s.alexId, link_kind: "advanced_connections" },
    ]),
  );
});

it("inbox returns only counts, times and the viewer's own pointer to current admins", async () => {
  const { requestId } = await ask(s.samId);
  const notify = () =>
    createAdvancedJobs(s.stack.built.core).notifyAdmins({ organizationId: s.orgA, requestId });
  await notify();
  expect(await inbox(s.samId)).toBeNull();
  expect(await inbox(s.eveId, s.orgB)).not.toEqual(expect.objectContaining({ id: requestId }));
  expect(await inbox(s.victorId)).toEqual({
    id: requestId,
    openedAt: expect.any(String),
    expiresAt: expect.any(String),
    waitingCount: expect.any(Number),
    cardMessageId: expect.any(String),
  });
  const pending = await inbox(s.victorId);
  const view = async () =>
    (await ok(s.victor.request("GET", `/api/v1/cards/${pending?.cardMessageId}`))).connect;
  expect(await view()).toMatchObject({ widget: "turn_on", viewerIsAsker: true });
  const { env } = s.stack.built.core;
  const { composioBaseUrl } = env;
  try {
    Object.assign(env, { composioBaseUrl: null });
    expect(await inbox(s.victorId)).toBeNull();
    expect((await view())?.viewerIsAsker).toBeFalsy();
  } finally {
    Object.assign(env, { composioBaseUrl });
  }
  expect(await inbox(s.alexId)).toMatchObject({ cardMessageId: null });
  await s.su.query("update app.org_members set role='standard' where user_id=$1", [s.alexId]);
  expect(await inbox(s.alexId)).toBeNull();
});

it("selects administrators at dispatch and refreshes the same card when another member joins", async () => {
  const stack = await startAdvancedStack();
  try {
    const { orgA: organizationId, alexId, victorId, samId, su } = stack;
    const core = stack.stack.built.core;
    for (const admin of [stack.victor, stack.alex]) {
      const atlas = await ok(admin.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
      await su.query("update app.agents set status='ready' where id=$1", [atlas.agent.id]);
    }
    const role = (value: string) =>
      su.query("update app.org_members set role=$1 where user_id=$2", [value, alexId]);
    await role("admin");
    const queue = (userId: string) =>
      core.db.withTenant({ organizationId, userId }, (tx) =>
        ensureAdvancedRequest(core, tx, { organizationId, userId, toolkit: "gmail", connectRequestId: null }),
      );
    const { requestId } = await queue(samId);
    const dispatch = () => createAdvancedJobs(core).notifyAdmins({ organizationId, requestId });
    const cards = async () =>
      (
        await su.query(
          "select a.admin_user_id, a.message_id,c.version from app.advanced_connection_admin_cards a join app.message_cards c on c.message_id=a.message_id where a.request_id=$1",
          [requestId],
        )
      ).rows;
    const notices = async () =>
      (
        await su.query(
          "select user_id from app.notices where kind='connections.advanced_requested' and organization_id=$1",
          [organizationId],
        )
      ).rows;
    await role("standard");
    await dispatch();
    const first = await cards();
    expect(first).toEqual([{ admin_user_id: victorId, message_id: expect.any(String), version: 1 }]);
    expect(await notices()).toEqual([{ user_id: victorId }]);
    const view = async () =>
      (await ok(stack.victor.request("GET", `/api/v1/cards/${first[0]?.message_id}`))).connect;
    expect(await view()).toMatchObject({ widget: "turn_on", waitingCount: 1 });
    expect((await queue(alexId)).requestId).toBe(requestId);
    await dispatch();
    expect(await cards()).toEqual([{ ...first[0], version: 2 }]);
    expect(await notices()).toEqual([{ user_id: victorId }]);
    expect(await view()).toMatchObject({ widget: "turn_on", waitingCount: 2 });
  } finally {
    await stack.stop();
  }
}, 60000);
