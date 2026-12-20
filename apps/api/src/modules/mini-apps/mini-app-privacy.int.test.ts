import { randomUUID } from "node:crypto";
import { AgentChannelMiniAppDraftResponse, inspectionExample, MiniAppDraft } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import type { SandboxStack } from "../../testing-sandbox";
import { ok } from "../../testing-skills";
import { miniAppAgentStack } from "../agent-channel/mini-app-fixtures";

let s: SandboxStack;
beforeAll(async () => {
  s = await miniAppAgentStack();
});
afterAll(async () => s?.stop());

it("mini-app-privacy: the source and title exist for their owner and never become chat, search, ticket, claim or audit data", async () => {
  const sourceText = "InspectionCanary" + randomUUID().slice(0, 8);
  const title = "ScopingCanary" + randomUUID().slice(0, 8);
  const eventId = String((await s.turnOf(s.sam, s.samDm)).eventId);
  const source = inspectionExample.source.replace("Inspection visits", sourceText);
  const response = await s.cell("/mini-apps/draft", {
    eventId,
    kind: "draft",
    source,
    manifest: { ...inspectionExample.manifest, title },
  });
  const card = AgentChannelMiniAppDraftResponse.parse(response.body);
  if (!card.ok || card.kind !== "draft") throw new Error("Missing authorized draft.");
  const path = "/api/v1/mini-apps/drafts/" + card.versionId;
  const own = MiniAppDraft.parse(await ok(s.sam.request("GET", path)));
  expect(own.title === title).toBe(true);
  const bytes = await fetch(s.stack.baseUrl + path + "/source", {
    headers: { origin: WEB_ORIGIN, cookie: s.sam.cookieHeader, "sec-fetch-dest": "empty" },
    redirect: "error",
  });
  expect(bytes.status).toBe(200);
  expect((await bytes.text()) === source).toBe(true);
  const history = await ok(s.sam.request("GET", "/api/v1/conversations/" + s.samDm + "/messages?limit=50"));
  expect(JSON.stringify(history).includes(card.messageId)).toBe(true);
  const audit = await s.su.query(
    "select action,agent_id,user_id,metadata from app.audit_events where resource_type='mini_app' and resource_id=$1",
    [card.appId],
  );
  const created = audit.rows.filter((row) => row.action === "mini_app.draft_created");
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({
    user_id: s.samId,
    agent_id: s.scoutId,
    metadata: { versionId: card.versionId },
  });
  const records = await s.su.query(
    "select to_jsonb(t) as fact from app.agent_tool_calls t where event_id=$1",
    [eventId],
  );
  expect(records.rows).toHaveLength(1);
  const projection = await s.su.query("select to_jsonb(m) as message from app.messages m where id=$1", [
    card.messageId,
  ]);
  expect(projection.rows).toHaveLength(1);
  const streams = await s.su.query("select payload from app.stream_events where stream_id=$1", [
    "conv:" + s.samDm,
  ]);
  expect(streams.rows.length).toBeGreaterThan(0);
  const cardView = await ok(s.sam.request("GET", "/api/v1/cards/" + card.messageId));
  const rejected: unknown[] = [];
  for (const actor of [s.victor, s.alex, s.eve]) {
    const actual = await actor.request("GET", path);
    const missing = await actor.request("GET", "/api/v1/mini-apps/drafts/" + randomUUID());
    expect(actual.status).toBe(404);
    expect(actual.body).toEqual(missing.body);
    rejected.push(actual.body);
  }
  const surface = JSON.stringify([
    history,
    card,
    cardView,
    audit.rows,
    records.rows,
    projection.rows,
    streams.rows,
    rejected,
  ]);
  for (const secret of [title, sourceText]) {
    const search = await ok(s.sam.request("GET", "/api/v1/search/messages?q=" + secret));
    expect(search.hits).toEqual([]);
    expect(surface.includes(secret)).toBe(false);
  }
  const summary = await ok(s.sam.request("GET", "/api/v1/search/messages?q=draft"));
  expect(JSON.stringify(summary.hits).includes(card.messageId)).toBe(true);
  // A silent log sink would make every redaction assertion below vacuous.
  expect(s.logs.some((line) => line.includes('"level":'))).toBe(true);
  const telemetry = s.logs.join("");
  expect(
    [title, sourceText, source, s.sam.cookieHeader, process.cwd()].some((value) => telemetry.includes(value)),
  ).toBe(false);
});
