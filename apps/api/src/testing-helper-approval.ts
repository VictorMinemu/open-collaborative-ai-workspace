import { afterAll, beforeAll, expect } from "vitest";
import {
  assertNoGlobalFetch,
  type ConnectorsStack,
  connectOAuth,
  ok,
  registerConnector,
  startConnectorsStack,
} from "./testing-connectors";
import { dispatchTestHelper, type TestHelper } from "./testing-helper-delivery";
import { helperParent } from "./testing-helpers";
import { withPrivateCell } from "./testing-private";
import { type Res, SANDBOX_CELL_TOKEN } from "./testing-sandbox";

export function useHelperApproval() {
  let stack: ConnectorsStack;
  const setup = async () => {
    stack = await startConnectorsStack({
      fake: { listRecords: true },
      env: { OCW_CELL_TOKEN: SANDBOX_CELL_TOKEN },
    });
    const { sam, victor, su, orgA, victorId } = stack;
    const server = await registerConnector(stack, { name: "Issue tracker" });
    const connector = String(server.safeName),
      tool = "create_record",
      logical = `${connector}__${tool}`,
      lookup = `${connector}__list_records`;
    for (const who of [victor, sam]) expect((await connectOAuth(stack, who, server.id)).status).toBe(302);
    const scoutId = String(
      (
        await ok(
          victor.request("POST", "/api/v1/agents", {
            name: "Scout",
            username: "scout",
            instructions: "Check project details.",
            modelProvider: "mock",
            modelId: "mock-1",
          }),
        )
      ).id,
    );
    const samDm = String(
      (await ok(sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] }))).id,
    );
    await ok(
      victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
        tools: [logical, lookup].map((tool) => ({ sourceKind: "mcp", sourceId: server.id, tool })),
      }),
    );
    const [rule] = (
      await su.query(
        `insert into app.tool_approval_policies (organization_id,tool_pattern, mode,approver_kind,approver_user_ids,created_by,updated_by,reusable_scopes)
   values($1,$2,'always','requester','{}',$3,$3,ARRAY['task']),($1,$4,'always','requester','{}',$3,$3,ARRAY['task']) returning id`,
        [orgA, logical, victorId, lookup],
      )
    ).rows;
    const cell = async (path: string, body: unknown, token = SANDBOX_CELL_TOKEN): Promise<Res> => {
      const res = await fetch(`${stack.stack.baseUrl}/agent-channel/v1${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const s = { ...stack, scoutId, samDm, cell };
    const core = s.stack.built.core;
    const request = async (id: string) =>
      (await su.query("select * from app.approval_requests where id=$1", [id])).rows[0];
    const decide = async (id: string, scope = "once", outcome = "approved") =>
      sam.request("POST", `/api/v1/approvals/${id}/decision`, {
        outcome,
        actionHash: (await request(id)).action_hash,
        ...(outcome === "approved" ? { scope } : {}),
      });
    const call = (x: TestHelper, title: string | null = "Check the launch") =>
      x.call(
        "/connectors/call",
        title === null
          ? { connector, tool: "list_records", arguments: {} }
          : { connector, tool, arguments: { title } },
      );
    const ask = async (x: TestHelper, title?: string | null) => {
      const response = await call(x, title);
      expect(response.body?.error?.code, JSON.stringify(response.body)).toBe("approval_required");
      const [row] = (
        await su.query("select * from app.approval_requests where event_id=$1 and kind='tool.call'", [
          x.input.eventId,
        ])
      ).rows;
      expect(row.status).toBe("pending");
      return String(row.id);
    };
    const parent = async () => {
      const p = await helperParent(s);
      const launch = async (name: string) => {
        const { helperId } = await p.launch(name);
        const h = await dispatchTestHelper(core, p, helperId);
        const entry = await h.accepted();
        expect(entry.turn.tools).toContain(logical);
        return h;
      };
      return { p, launch };
    };
    return {
      s,
      core,
      ruleId: rule.id as string,
      logical,
      lookup,
      server,
      request,
      decide,
      call,
      ask,
      parent,
    };
  };
  let context: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    context = await setup();
  }, 240000);
  afterAll(async () => {
    if (stack)
      try {
        assertNoGlobalFetch(stack);
      } finally {
        await stack.stop();
      }
  });
  return (work: (c: typeof context) => Promise<void>) => withPrivateCell(context.s, () => work(context));
}
