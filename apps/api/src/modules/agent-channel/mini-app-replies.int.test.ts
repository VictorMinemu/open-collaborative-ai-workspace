import { randomUUID } from "node:crypto";
import { contactExample, type MiniAppScope, miniAppToolRefused } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SandboxStack } from "../../testing-sandbox";
import { ok } from "../../testing-skills";
import { agentRelease, appChannel, appTurn, miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
beforeAll(async () => {
  s = await miniAppAgentStack();
});
afterAll(async () => s?.stop());
const reference = async (eventId: string, scope: MiniAppScope) =>
  (await s.cell("/mini-apps/draft", { kind: "reference", eventId, scope })).body;

it("posts a reviewed form as a neutral signed-in reference without granting public access", async () => {
  const { scope } = await agentRelease(s, { kind: "person", id: s.samId }, contactExample);
  const { eventId } = await appTurn(s);
  const result = await reference(eventId, scope);
  expect(result).toMatchObject({
    ok: true,
    kind: "reference",
    appId: scope.appId,
    releaseId: scope.releaseId,
  });
  const card = await ok(s.sam.request("GET", "/api/v1/cards/" + result?.messageId));
  expect(card).toMatchObject({
    kind: "mini_app",
    title: "Mini app",
    actions: [],
    fields: [],
    miniApp: { appId: scope.appId, releaseId: scope.releaseId, form: true, state: "current" },
  });
  const rows = await s.su.query(
    "select (select count(*)::int from app.mini_app_links) as links,(select count(*)::int from app.mini_app_grants where app_id=$1) as grants",
    [scope.appId],
  );
  expect(rows.rows).toEqual([{ links: 0, grants: 1 }]);
});

it("withholds an inaccessible, changed or guessed reference and a request in a tainted turn", async () => {
  const { scope } = await agentRelease(s);
  const room = await appChannel(s, "restricted-form");
  const denied = miniAppToolRefused("app_unavailable");
  expect(await reference((await appTurn(s, room)).eventId, scope)).toEqual(denied);
  for (const invalid of [
    { ...scope, releaseId: randomUUID() },
    { ...scope, digest: "a".repeat(64) },
    { ...scope, appId: randomUUID() },
  ]) {
    expect(await reference((await appTurn(s)).eventId, invalid)).toEqual(denied);
  }
  const { eventId } = await appTurn(s);
  await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [eventId]);
  expect(await reference(eventId, scope)).toEqual(denied);
  expect(
    (await s.su.query("select message_id from app.mini_app_cards where app_id=$1", [scope.appId])).rows,
  ).toEqual([]);
});

it("waits for the channel root before reserving its stream for a mini app card", async () => {
  const { scope } = await agentRelease(s, { kind: "organization", id: s.orgA });
  const room = await appChannel(s, "concurrent-replies");
  const { eventId } = await appTurn(s, room);
  let pending: ReturnType<typeof reference> | undefined;
  await s.su.query("begin");
  try {
    const held = await s.su.query(
      `select m.id from app.messages m join app.agent_turns t on t.message_id=m.id
        where t.event_id=$1 and m.conversation_id=$2 and m.thread_id is null for no key update of m`,
      [eventId, room],
    );
    expect(held.rowCount).toBe(1);
    pending = reference(eventId, scope);
    await expect
      .poll(
        async () => {
          const { rows } = await s.su.query(`select exists(select 1 from pg_locks
        where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`);
          return rows[0].blocked;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    const stream = await s.su.query("select id from app.streams where id=$1 for update nowait", [
      `conv:${room}`,
    ]);
    expect(stream.rowCount).toBe(1);
  } finally {
    await s.su.query("rollback");
    await pending;
  }
  expect(await pending).toMatchObject({ ok: true, kind: "reference" });
});

it("requires reader access for every recipient in a private channel", async () => {
  const { scope } = await agentRelease(s, { kind: "organization", id: s.orgA });
  const conversationId = await appChannel(s, "release-announcements");
  const { eventId } = await appTurn(s, conversationId);
  const result = await reference(eventId, scope);
  expect(result).toMatchObject({ ok: true, kind: "reference" });
  const path = "/api/v1/cards/" + result?.messageId;
  expect((await ok(s.alex.request("GET", path))).miniApp).toMatchObject({ state: "current" });
  await ok(s.alex.request("POST", "/api/v1/channels/" + conversationId + "/leave"));
  expect((await s.alex.request("GET", path)).status).toBe(404);
});
