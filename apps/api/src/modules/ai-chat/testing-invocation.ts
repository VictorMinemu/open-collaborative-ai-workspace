import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { startAiStack } from "../../testing-ai";
import { ok } from "../../testing-sandbox";
import { createModelGateway } from "../model-gateway";
export async function invocationFixture() {
  const stack = await startAiStack();
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const user = new TestClient(stack.baseUrl);
  const setup = await ok(
    user.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Trial User",
      email: "trial@example.test",
      password: "correct-horse-battery",
      orgName: "Trial",
    }),
  );
  const organizationId = (setup.organization as { id: string }).id;
  const userId = (setup.user as { id: string }).id;
  const core = stack.built.core;
  const model = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;
  const gateway = createModelGateway(core);
  const resolved = await core.db.withTenant({ organizationId, userId }, (tx) =>
    gateway.resolve(tx, model, userId),
  );
  const create = async (body: string) => {
    const res = await ok(
      user.request("POST", "/api/v1/ai-chats", { clientMessageId: randomUUID(), body, model }),
      201,
    );
    return { id: (res.generation as { id: string }).id, chat: (res.chat as { id: string }).id };
  };
  const receipts = async (id: string) =>
    (
      await su.query(
        "select a.producer,a.ordinal,a.state,a.coverage,u.kind,u.requester_user_id,u.generation_id,u.subject_id,u.cost_micros_usd from app.usage_attempts a left join app.ai_usage_records u on u.id=a.ledger_id where a.execution_key=$1 order by a.producer,a.ordinal",
        [id],
      )
    ).rows;
  const wait = async (id: string, count: number) => {
    await expect
      .poll(async () => (await receipts(id)).filter((r) => r.state === "settled").length, { timeout: 15_000 })
      .toBe(count);
    return receipts(id);
  };
  return {
    core,
    user,
    create,
    resolved,
    su,
    receipts,
    wait,
    stack,
    organizationId,
    userId,
    async stop() {
      await su.end();
      await stack.stop();
    },
  };
}
