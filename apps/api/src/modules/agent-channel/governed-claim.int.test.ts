import { randomUUID } from "node:crypto";
import { MAX_TOOL_CALLS_PER_TURN } from "@ocw/contracts";
import { beforeAll, expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { toolPost } from "../../testing-keys-channel";
import { govern } from "../../testing-quorum";
import { approvalRow, decideAs, ok, seedTurn, TOOL } from "../../testing-tool-approvals";

const setup = keysFixture();
beforeAll(async () => {
  await govern(setup());
});
it.each([false, true])(
  "stages a governed reviewed tool on its real route, with one claim and no spend on a blocked attempt (session read %s)",
  async (sessionRead) => {
    const f = setup();
    await ok(
      f.victor.request("PATCH", `/api/v1/agents/${f.keeperId}/capabilities`, {
        internet: true,
        tools: [{ sourceKind: "mcp", sourceId: f.notesId, tool: TOOL }],
      }),
    );
    const t = await seedTurn(f);
    if (sessionRead)
      await f.su.query("update app.agent_turns set session_output_read=true where event_id=$1", [t.eventId]);
    const send = () =>
      toolPost(f, "tool-calls", {
        agentId: t.agentId,
        eventId: t.eventId,
        tool: TOOL,
        toolCallId: randomUUID(),
        params: {},
        arguments: { note: sessionRead ? "after session" : "synthetic" },
      });
    const first = await send();
    expect(first.code).toBe("approval_required");
    const id = first.body.approval?.id;
    if (!id) throw new Error("Missing request");
    for (const voter of [f.marta, f.luis])
      expect((await decideAs(f, voter, id, "approved")).status).toBe(200);
    await f.su.query("update app.agent_turns set tool_calls=$1 where event_id=$2", [
      MAX_TOOL_CALLS_PER_TURN,
      t.eventId,
    ]);
    expect((await send()).code).toBe("cap_reached");
    expect((await approvalRow(f, id)).consumed_at).toBeNull();
    await f.su.query("update app.agent_turns set tool_calls=0 where event_id=$1", [t.eventId]);
    const results = await Promise.all([send(), send()]);
    expect(results.filter((x) => x.body.allowed)).toHaveLength(1);
    expect((await approvalRow(f, id)).status).toBe("applied");
    expect(
      (await f.su.query("select session_output_read from app.agent_turns where event_id=$1", [t.eventId]))
        .rows[0]?.session_output_read,
    ).toBe(sessionRead);
  },
);
