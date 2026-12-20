import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { keysFixture, syntheticFinding } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";

const fixture = keysFixture();
it("refuses AI title, retry and queue input, and stops a previously unsafe turn at regenerate", async () => {
  const { victor, stack, eve, su } = fixture();
  const url = "/api/v1/ai-chats";
  const base = {
    model: { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" },
    clientMessageId: randomUUID(),
  };
  const { chat, userMessage, generation } = await ok(
    victor.request("POST", url, { ...base, body: "What is a test?" }),
    201,
  );
  await eventually(
    async () =>
      (await su.query("select status from app.ai_generations where id=$1", [generation.id])).rows[0]
        .status !== "running",
  );
  const send = `${url}/${chat.id}/messages`;
  const input = { ...base, body: syntheticFinding() };
  for (const path of [url, send]) {
    for (const clientMessageId of [base.clientMessageId, randomUUID()]) {
      const result = await victor.request("POST", path, { ...input, clientMessageId });
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ error: { code: "secret_detected" } });
    }
  }
  expect((await eve.request("POST", send, input)).status).toBe(404);
  expect(
    (await su.query("select count(*) as n from app.messages where body=$1", [input.body])).rows[0].n,
  ).toBe("0");
  await su.query("update app.messages set body=$1 where id=$2", [input.body, userMessage.id]);
  expect((await victor.request("POST", `${url}/${chat.id}/regenerate`, {})).status).toBe(400);
  expect(JSON.stringify([stack.fake.requests(), stack.logs]).includes(input.body)).toBe(false);
});
