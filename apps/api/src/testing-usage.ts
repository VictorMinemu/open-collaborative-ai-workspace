import pg from "pg";
import { expect } from "vitest";
import { TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { eventually } from "./testing-device";
import { startModelProxyStack } from "./testing-model-proxy";
import { ok } from "./testing-sandbox";
import { CLAUDE_CATALOG, connectWithProject, invite, pairDevice } from "./testing-workzone";

/** A single synthetic, unprivileged payer and an isolated fake upstream. */
export async function startUsageWorkspace(proxy: boolean, receipts = false) {
  const stack = await startModelProxyStack();
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Usage owner",
      email: "admin@usage.test",
      password: "a-test-only-password",
      orgName: "Lab",
    }),
  );
  const org = (setup.organization as { id: string }).id;
  const { userId, client } = await invite(stack, admin, "dev@usage.test", "Developer", "developer");
  const other = await invite(stack, admin, "other@usage.test", "Other", "developer");
  const { open, device } = await attachUsageDevice(stack, su, admin, client, proxy, receipts);
  return {
    open,
    device,
    userId,
    other,
    org,
    su,
    stack,
    client,
    admin,
    async stop() {
      await device.close();
      await su.end();
      await stack.stop();
    },
  };
}

/** Use the same authenticated device and transport in a multi-producer test world. */
export async function attachUsageDevice(
  stack: TestStack,
  su: pg.Client,
  admin: TestClient,
  client: TestClient,
  proxy: boolean,
  receipts = false,
) {
  const paired = await pairDevice(stack, client, "Local lab");
  const { device, projectId } = await connectWithProject(
    stack,
    client,
    paired.token,
    { localId: "local-lab", name: "Lab" },
    {
      ...(proxy ? { accountPool: 1, modelProxy: 1, claudeLoggedIn: false, codexLoggedIn: false } : {}),
      ...(receipts
        ? {
            usageReceipts: {
              version: 1 as const,
              "claude-code": "aggregate" as const,
              codex: "partial" as const,
            },
          }
        : {}),
    },
  );
  if (proxy)
    await ok(
      admin.request("POST", "/api/v1/account-pool/claude/accounts", {
        label: "Local",
        token: ["sk", "ant", "oat01", "U".repeat(48)].join("-"),
      }),
    );
  async function open() {
    const { id } = (await ok(
      client.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code" }),
    )) as { id: string };
    const start = await device.command("session.start", id);
    device.ack(start.id);
    device.event(id, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: `local-${id}`,
      model: "claude-opus-5-5",
      permissionMode: "default",
    });
    device.event(id, { type: "session.state", status: "idle" });
    await eventually(
      async () =>
        ((await client.request("GET", `/api/v1/work-sessions/${id}`)).body?.session as { status?: string })
          ?.status === "idle",
    );
    const jwt = (start.payload.account as { token?: string } | undefined)?.token;
    async function prompt() {
      const r = await ok(
        client.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Summarize a fixture." }),
      );
      const cmd = await device.command("prompt", id);
      expect(cmd.payload.promptId).toEqual(r.id);
      device.ack(cmd.id);
      return {
        id: r.id as string,
        grant: cmd.payload.executionGrant as { id: string; model: string } | undefined,
      };
    }
    async function generate(stream = true) {
      const res = await fetch(`${stack.baseUrl}/api/v1/model-proxy/anthropic/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-opus-5-5",
          max_tokens: 64,
          stream,
          system: [{ type: "text", text: "You are Claude Code." }],
          messages: [{ role: "user", content: "Hello [[cache:3]]" }],
        }),
      });
      await res.arrayBuffer();
      return res.status;
    }
    const rows = async () =>
      (
        await su.query(
          "select a.state,a.coverage,a.grant_id,a.execution_key,a.ordinal,u.kind,u.subject_id,u.requester_user_id,u.input_tokens,u.model_id,u.cost_micros_usd from app.usage_attempts a join app.ai_usage_records u on u.id=a.ledger_id where u.work_session_id=$1 order by a.created_at",
          [id],
        )
      ).rows;
    async function changeNextModel(promptId: string) {
      device.event(id, { type: "prompt.started", promptId });
      device.capabilities([CLAUDE_CATALOG], false);
      await eventually(async () => {
        const { rows } = await su.query(
          "select s.model from app.work_sessions s join app.devices d on d.id=s.device_id where s.id=$1 and s.status='running' and jsonb_array_length(d.runtime_catalog)>0",
          [id],
        );
        return rows.length === 1;
      });
      const updated = await client.request("PATCH", `/api/v1/work-sessions/${id}/settings`, {
        model: "sonnet",
      });
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({ model: "sonnet" });
    }
    return { id, jwt: jwt ?? "", prompt, generate, rows, changeNextModel };
  }
  return { open, device };
}
