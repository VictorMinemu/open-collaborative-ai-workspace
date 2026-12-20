import { randomUUID } from "node:crypto";
import {
  AgentChannelMiniAppQueryResponse,
  inspectionExample,
  type MiniAppScope,
  miniAppToolRefused,
  sampleVisit,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SandboxStack } from "../../testing-sandbox";
import { seedDocument } from "../mini-apps/fixtures";
import { agentRelease, appChannel, appTurn, miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
beforeAll(async () => {
  s = await miniAppAgentStack();
});
afterAll(async () => s?.stop());
const denied = miniAppToolRefused("app_unavailable");
const query = async (eventId: string, scope: MiniAppScope, over: object = {}) => {
  const call = { op: "ocw.db.query", alias: "visits", query: { fields: ["site"], count: true }, ...over };
  const res = await s.cell("/mini-apps/query", { eventId, scope, call });
  expect(res.status).toBe(200);
  return AgentChannelMiniAppQueryResponse.parse(res.body);
};
const data = async (scope: MiniAppScope, userId: string, site: string) =>
  seedDocument(s, scope.appId, inspectionExample.manifest.collections[0]!.id, userId, {
    ...sampleVisit,
    site,
  });

it("intersects every current reader, the bound projection and a single authorized person for private rows", async () => {
  const input = structuredClone(inspectionExample);
  const c = input.manifest.collections[0]!;
  c.mode = "personal";
  c.source = { kind: "documents", publicFields: [] };
  const { scope } = await agentRelease(s, { kind: "organization", id: s.orgA }, input);
  const mine = await data(scope, s.samId, "East entrance");
  const hidden = await data(scope, s.alexId, "Private west wing");
  const { eventId } = await appTurn(s);
  const result = await query(eventId, scope);
  expect(result).toMatchObject({
    ok: true,
    page: {
      kind: "page",
      count: 1,
      rows: [{ id: mine, untrusted: true, values: { site: "East entrance" } }],
    },
  });
  expect(JSON.stringify(result)).not.toMatch(/Private west wing|report|priority|generation|releaseId/);
  const missing = await s.cell("/mini-apps/query", {
    eventId,
    scope,
    call: { op: "ocw.db.get", id: hidden, alias: "visits" },
  });
  expect(missing.body).toEqual(
    (
      await s.cell("/mini-apps/query", {
        eventId,
        scope,
        call: { op: "ocw.db.get", id: randomUUID(), alias: "visits" },
      })
    ).body,
  );
  const room = await appChannel(s, "shared-schedule");
  expect(await query((await appTurn(s, room)).eventId, scope)).toEqual(denied);
  const audits = await s.su.query("select metadata from app.audit_events where agent_id=$1", [s.scoutId]);
  expect(JSON.stringify(audits.rows)).not.toMatch(/East entrance|Private west wing/);
});

it("allows an entirely granted group and withholds an empty page and count after a reader loses access", async () => {
  const { scope } = await agentRelease(s, { kind: "organization", id: s.orgA });
  const room = await appChannel(s, "whole-crew");
  const { eventId } = await appTurn(s, room);
  expect(await query(eventId, scope)).toMatchObject({ ok: true, page: { count: 0, rows: [] } });
  const rule = await s.victor.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: s.alexId,
    permission: "mini_app.use",
    effect: "deny",
  });
  expect(rule.status).toBe(200);
  expect(await query(eventId, scope)).toEqual(denied);
  expect(await query(eventId, { ...scope, appId: randomUUID() })).toEqual(denied);
});

it("blocks stale offers and authority changes mid-turn and counts even a query producing no rows", async () => {
  const { scope, grant } = await agentRelease(s);
  const { eventId } = await appTurn(s);
  expect(await query(eventId, scope, { query: { fields: ["unavailable"] } })).toEqual(denied);
  expect(await query(eventId, scope)).toMatchObject({ ok: true, page: { rows: [] } });
  await s.su.query("delete from app.mini_app_grants where id=$1", [grant]);
  expect(await query(eventId, scope)).toEqual(denied);
  const turn = await s.su.query("select tool_calls,tainted from app.agent_turns where event_id=$1", [
    eventId,
  ]);
  expect(turn.rows[0].tainted).toBe(true);
  expect(turn.rows[0].tool_calls).toBeGreaterThan(0);
});

it("checks the triggering message again and never resolves an event after completion", async () => {
  const { scope } = await agentRelease(s);
  const ev = await appTurn(s);
  await s.su.query("update app.messages set deleted_at=now() where id=$1", [ev.message.id]);
  expect(await query(ev.eventId, scope)).toEqual(denied);
  const next = await appTurn(s);
  await s.su.query("update app.agent_turns set done_at=now() where event_id=$1", [next.eventId]);
  expect(await query(next.eventId, scope)).toEqual(denied);
});
