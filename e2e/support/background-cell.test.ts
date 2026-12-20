import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { BackgroundConnectorStats } from "../../packages/contracts/src/testing-background-proof";
import { BackgroundCell, backgroundCall, backgroundClaim } from "./background-cell";

it("keeps only the synthetic call count, never connector accounts or tokens", () => {
  expect(BackgroundConnectorStats.parse({ mcpCalls: 3, accessTokens: ["PRIVATE"] })).toEqual({ mcpCalls: 3 });
  for (const mcpCalls of [undefined, 1.5, -1, "2"])
    expect(BackgroundConnectorStats.safeParse({ mcpCalls }).success).toBe(false);
});
const agentId = randomUUID(),
  organizationId = randomUUID();
const topic = `cell:${organizationId}`;
function event(connectionId: string) {
  return {
    eventId: randomUUID(),
    laneId: randomUUID(),
    seq: 1,
    agentId,
    type: "agent.helper.v1" as const,
    connectionId,
    organizationId,
    cellId: organizationId,
  };
}
it("withholds old or mismatched offers, stops a queued admission, then ignores its replay", async () => {
  const post = vi.fn(async () => ({ status: 403, body: null })),
    cell = new BackgroundCell();
  const before = event(randomUUID());
  await cell.handleBackground(before, topic, post);
  const offer = cell.negotiate();
  await cell.handleBackground(before, topic, post);
  const first = event(offer.connectionId),
    hold = cell.hold("admit");
  const pending = cell.handleBackground(first, topic, post);
  const arrived = await hold.entered;
  expect(arrived.eventId).toBe(first.eventId);
  cell.stop(first.eventId, agentId);
  await pending;
  await cell.handleBackground(first, topic, post);
  expect(post).not.toHaveBeenCalled();
  expect(cell.history.at(-1)?.stage).toBe("stopped");
});
it("admits two distinct lanes independently, releases the second first, and records real HTTP denials without content", async () => {
  const cell = new BackgroundCell(),
    offer = cell.negotiate();
  const left = event(offer.connectionId),
    right = event(offer.connectionId);
  const post = vi.fn(async () => ({ status: 409, body: { error: "SECRET" } }));
  const a = cell.hold("admit"),
    b = cell.hold("admit");
  const first = cell.handleBackground(left, topic, post),
    second = cell.handleBackground(right, topic, post);
  await Promise.all([a.entered, b.entered]);
  b.release();
  await second;
  expect(cell.history.at(-1)).toMatchObject({ eventId: right.eventId, stage: "denied", status: 409 });
  expect(post).toHaveBeenCalledTimes(1);
  a.release();
  await first;
  expect(post).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(cell.history)).not.toMatch(/SECRET|assignment/);
});
it("only makes a claim with a checked reference and cannot replace a parent’s identity", () => {
  expect(backgroundClaim([])).toEqual({ status: "unresolved", claims: [] });
  const ref = { kind: "message" as const, id: randomUUID(), version: "1" };
  expect(backgroundClaim([ref])).toMatchObject({ status: "complete", claims: [{ references: [ref] }] });
  const origin = { agentId, eventId: randomUUID() };
  expect(backgroundCall(origin, "ocw_subagent_list", { eventId: randomUUID() })).toBeNull();
  expect(backgroundCall(origin, "ocw_subagent_list", {})).toEqual({ path: "/subagents/list", body: origin });
  expect(
    backgroundCall(origin, "ocw_subagent_launch", {
      name: "One",
      assignment: "Compare",
      preapprovedTools: ["read"],
    }),
  ).toBeNull();
});
