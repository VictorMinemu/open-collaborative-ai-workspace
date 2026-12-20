import { randomUUID } from "node:crypto";
import { inspectionExample, MINI_APP_TOOL_NAMES, miniAppToolRefused, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SandboxStack } from "../../testing-sandbox";
import { agentRelease, appTurn, miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
beforeAll(async () => {
  s = await miniAppAgentStack();
});
afterAll(async () => s?.stop());

it("rejects all three well-formed operations on an expired or stopped event with attributed denials", async () => {
  const { scope } = await agentRelease(s);
  for (const reason of ["stopped", "done", "expired"]) {
    const { eventId } = await appTurn(s);
    if (reason === "stopped")
      await s.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [eventId]);
    if (reason === "done")
      await s.su.query("update app.agent_turns set done_at=now() where event_id=$1", [eventId]);
    if (reason === "expired")
      await s.su.query("update app.agent_turns set created_at=now()-interval '25 hours' where event_id=$1", [
        eventId,
      ]);
    const calls = [
      s.cell("/mini-apps/draft", { eventId, kind: "draft", ...inspectionExample }),
      s.cell("/mini-apps/query", {
        eventId,
        scope,
        call: { op: "ocw.db.query", alias: "visits", query: {} },
      }),
      s.cell("/mini-apps/change", {
        eventId,
        scope,
        call: { op: "ocw.db.create", alias: "visits", values: sampleVisit },
      }),
    ];
    for (const response of await Promise.all(calls))
      expect(response.body).toEqual(miniAppToolRefused("app_unavailable"));
    const rows = await s.su.query(
      "select resource_id from app.audit_events where action='bot.tool_call' and metadata->>'eventId'=$1 and result='denied' and agent_id=$2 and user_id=$3",
      [eventId, s.scoutId, s.samId],
    );
    expect(rows.rows.map((r) => r.resource_id).sort()).toEqual([...MINI_APP_TOOL_NAMES].sort());
  }
});

it("observes a committed Stop while waiting for a claim and creates no document, card or approval", async () => {
  const { scope } = await agentRelease(s);
  const { eventId } = await appTurn(s);
  const marker = "private-" + randomUUID();
  const call = { op: "ocw.db.create", alias: "visits", values: { ...sampleVisit, site: marker } };
  await s.su.query("begin");
  try {
    await s.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [eventId]);
    const result = s.cell("/mini-apps/change", { eventId, scope, call });
    const owner = (await s.su.query("select pg_backend_pid() as id")).rows[0].id;
    await expect
      .poll(
        async () => {
          const { rows } = await s.su.query(
            "select exists(select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))) as blocked",
            [owner],
          );
          return rows[0].blocked;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    await s.su.query("commit");
    expect((await result).body).toEqual(miniAppToolRefused("app_unavailable"));
  } catch (e) {
    await s.su.query("rollback");
    throw e;
  }
  const { rows } = await s.su.query(
    `select
    (select count(*)::int from app.mini_app_documents where app_id=$1) documents,
    (select count(*)::int from app.mini_app_cards where app_id=$1) cards,
    (select count(*)::int from app.approval_requests where event_id=$2) approvals,
    (select count(*)::int from app.agent_tool_calls where event_id=$2 and decision='allowed') claims,
    (select count(*)::int from app.audit_events where strpos(metadata::text,$3)>0) leaks`,
    [scope.appId, eventId, marker],
  );
  expect(rows).toEqual([{ documents: 0, cards: 0, approvals: 0, claims: 0, leaks: 0 }]);
  expect(s.logs.join("")).not.toContain(marker);
});
