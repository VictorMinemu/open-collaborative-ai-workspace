import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS } from "@ocw/contracts";
import { beforeAll, expect, it } from "vitest";
import { delegationActors, delegationCheckpoints } from "../../testing-delegation";
import { toolPost, useChannel } from "../../testing-keys-channel";
import { govern } from "../../testing-quorum";
import { approvalRow, callFor, decideAs, ok, requiredId, seedTurn, TOOL } from "../../testing-tool-approvals";

const fixture = useChannel();
let actors: Awaited<ReturnType<typeof delegationActors>>;
beforeAll(async () => {
  const f = fixture.setup();
  actors = await delegationActors(f);
  await govern(f, {
    groups: [
      { seats: 2, selectors: [actors.remi, actors.kit].map(({ userId }) => ({ kind: "user", userId })) },
    ],
  });
  await ok(
    f.victor.request("PATCH", `/api/v1/agents/${f.keeperId}/capabilities`, {
      internet: true,
      tools: [{ sourceKind: "mcp", sourceId: f.notesId, tool: TOOL }],
    }),
  );
}, 120_000);

it("keeps the owner's floor separate from both seats, current host, tenant and exact action", async () => {
  const f = fixture.setup();
  const turn = await seedTurn(f),
    args = { note: randomUUID() };
  const floor = { floor: "always" as const };
  const id = requiredId(await callFor(f, turn, args, floor));
  const pending = await approvalRow(f, id);
  expect(
    (
      await actors.riley.client.request("POST", `/api/v1/approvals/${id}/decision`, {
        outcome: "approved",
        actionHash: pending.action_hash,
      })
    ).status,
  ).not.toBe(200);
  expect((await f.eve.request("GET", `/api/v1/approvals/${id}`)).status).toBe(404);
  for (const actor of [actors.remi, actors.kit])
    expect((await decideAs(f, actor.client, id, "approved")).status).toBe(200);
  expect((await approvalRow(f, id)).status).toBe("pending");
  expect(requiredId(await callFor(f, turn, args, floor))).toBe(id);
  expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
  expect((await callFor(f, turn, { ...args, note: randomUUID() }, floor)).kind).not.toBe("grant");
  expect((await callFor(f, turn, args)).kind).not.toBe("grant");
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
  expect(await callFor(f, turn, args, floor)).toMatchObject({ kind: "grant", approvalId: id });
  expect(await callFor(f, turn, args, floor)).toMatchObject({ kind: "refused", reason: "approval_used" });
});

it("does not spend the prepared action on a stopped turn or transfer it to a tainted event", async () => {
  const f = fixture.setup();
  const turn = await seedTurn(f),
    args = { note: randomUUID() };
  const send = (eventId: string) =>
    toolPost(f, "tool-calls", {
      agentId: f.keeperId,
      eventId,
      tool: TOOL,
      toolCallId: randomUUID(),
      params: {},
      arguments: args,
    });
  const initial = await send(turn.eventId);
  const id = initial.body.approval?.id;
  if (!id) throw new Error("Expected a quorum request");
  for (const actor of [actors.remi, actors.kit])
    expect((await decideAs(f, actor.client, id, "approved")).status).toBe(200);
  await f.su.query("update app.agent_turns set stopped_at=clock_timestamp() where event_id=$1", [
    turn.eventId,
  ]);
  expect((await send(turn.eventId)).code).toBe("turn_stopped");
  const rerun = await seedTurn(f, { tainted: true });
  expect((await send(rerun.eventId)).body.allowed).toBe(false);
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
  expect(await delegationCheckpoints(f, [turn.eventId, rerun.eventId])).toMatchObject({
    allowed: 0,
    charged: 0,
  });
});

it("commits exactly one matching current real claim, and audits each allowed and denied attempt", async () => {
  const f = fixture.setup();
  const turn = await seedTurn(f),
    args = { note: randomUUID() };
  const send = () =>
    toolPost(f, "tool-calls", {
      agentId: f.keeperId,
      eventId: turn.eventId,
      tool: TOOL,
      toolCallId: randomUUID(),
      params: {},
      arguments: args,
    });
  const id = (await send()).body.approval?.id;
  if (!id) throw new Error("Expected a quorum request");
  await decideAs(f, actors.kit.client, id, "approved");
  expect((await send()).code).toBe("approval_pending");
  await decideAs(f, actors.remi.client, id, "approved");
  expect((await Promise.all([send(), send()])).filter((r) => r.body.allowed)).toHaveLength(1);
  expect(await delegationCheckpoints(f, [turn.eventId])).toMatchObject({
    allowed: 1,
    charged: 1,
    denied: 3,
    audited: 4,
  });
  expect((await approvalRow(f, id)).status).toBe("applied");
});

it("two votes still require the separate private key decision, with no host call before it", async () => {
  const f = fixture.setup();
  await govern(f, { tool: BUILTIN_TOOLS.httpRequest });
  const { call, authorize, state, turn } = await fixture.start();
  const before = fixture.hits();
  expect((await call()).code).toBe("key_use_pending");
  const id = (await state())?.approval_id;
  if (!id) throw new Error("No separate decision");
  for (const voter of [f.marta, f.luis]) expect((await decideAs(f, voter, id, "approved")).status).toBe(200);
  expect((await call()).status).not.toBe(200);
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
  expect(fixture.hits()).toBe(before);
  expect(await delegationCheckpoints(f, [turn.eventId])).toMatchObject({ charged: 0, allowed: 0 });
  await authorize();
  const eventId = (await state())?.continuation_id;
  if (!eventId) throw new Error("Missing continuation");
  expect((await call({ eventId })).status).toBe(200);
  expect(fixture.hits()).toBe(before + 1);
  expect((await state())?.status).toBe("consumed");
  expect((await approvalRow(f, id)).status).toBe("applied");
});
