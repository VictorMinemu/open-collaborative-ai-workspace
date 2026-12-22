import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { type Json, ok } from "../../testing-connectors";
import { eventually } from "../../testing-device";
import {
  type BridgeHost,
  completeBridgePrompt,
  connectorBridgeFixture,
  grantOf,
  startBridgePrompt,
} from "../../testing-work-connectors";
import { sharedSessionEvent } from "../work-session/service";

/**
 * Phase 07.42-17 (ADR-0117 §3): a call of the bridge has one row in the timeline, the API's own `connector.call`. The
 * runtime reports the same call as a tool of its own, and no id joins the two, so that row carries the fixed category
 * `Connector` and the web leaves it out. No other tool gets the category, whatever its name.
 */
const fixture = connectorBridgeFixture();
let host: BridgeHost;
let older: BridgeHost;
const OURS = "mcp__ocw_connectors__crm__whoami";

beforeAll(async () => {
  host = await fixture().host();
  older = await fixture().host({ bridge: null });
});

/** Sends one tool for each name and reads the rows back from the stream and from the session. */
async function rowsOf(on: BridgeHost, sessionId: string, names: string[], type = "tool.started") {
  const { s, ana } = fixture();
  const last = randomUUID();
  for (const name of names)
    on.device.event(sessionId, { type, toolUseId: randomUUID(), name, summary: `Connector ${name}` });
  on.device.event(sessionId, { type: "assistant.message", messageId: last, text: last });
  const stored = await eventually(async () => {
    const { rows } = await s.su.query(
      "select payload from app.stream_events where stream_id = $1 order by seq",
      [`ws:${sessionId}`],
    );
    return JSON.stringify(rows).includes(last) ? rows.map((r) => r.payload.event as Json) : undefined;
  });
  const detail = await ok(ana.request("GET", `/api/v1/work-sessions/${sessionId}`));
  const read = (detail.events as Json[]).map((e) => e.event as Json);
  const pick = (events: Json[]) => events.filter((e) => e?.type === type).map((e) => e.name);
  // What was stored reads the same again: a page opened later shows the same rows.
  expect(pick(read)).toEqual(pick(stored));
  for (const hidden of ["whoami", "ocw_connectors", "crm__"])
    expect(JSON.stringify([stored, read])).not.toContain(hidden);
  return pick(stored);
}

it("marks the bridge's own tools and nobody else's", async () => {
  const { lease } = grantOf(await startBridgePrompt(fixture().s, host, fixture().ana));
  expect(
    await rowsOf(host, lease.sessionId, [
      OURS,
      "mcp__ocw_connectors__unknown",
      // Of another server, of a repository, and a tool that only takes the category's name.
      "mcp__github__search_issues",
      "mcp__ocw_connectors_2__list",
      "ocw_connectors",
      "Connector",
      "Bash",
    ]),
  ).toEqual(["Connector", "Connector", "Tool", "Tool", "Tool", "Tool", "Bash"]);
  expect(await rowsOf(host, lease.sessionId, [OURS, "Connector"], "tool.requested")).toEqual([
    "Connector",
    "Tool",
  ]);
});

it("marks nothing without a grant: an older device, or a prompt that has none any more", async () => {
  const { s, ana } = fixture();
  const old = await startBridgePrompt(s, older, ana);
  expect(old.payload.connectors).toBeUndefined();
  expect(await rowsOf(older, old.sessionId, [OURS])).toEqual(["Tool"]);

  const { lease } = grantOf(await startBridgePrompt(s, host, ana));
  await completeBridgePrompt(s, host, lease);
  await eventually(
    async () =>
      (
        await s.su.query("select connector_generation g from app.work_sessions where id = $1", [
          lease.sessionId,
        ])
      ).rows[0]?.g === null,
  );
  expect(await rowsOf(host, lease.sessionId, [OURS])).toEqual(["Tool"]);
});

it("leaves a row stored before the category as it was", () => {
  const event = { type: "tool.started" as const, toolUseId: "t1", summary: "Tool started" };
  for (const name of ["Tool", OURS])
    expect(sharedSessionEvent({ ...event, name })).toMatchObject({ name: "Tool" });
  expect(sharedSessionEvent({ ...event, name: "Connector" })).toMatchObject({ name: "Connector" });
});
