import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { seedPlan, withoutTitles } from "../../testing-ai";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { inviteText, privateTransferSource, reviewTransfer, transferApi } from "../../testing-transfers";

const get = keysFixture();
it("keeps the transfer attributed and untrusted in the provider input after a removal, retry and restored grant", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  for (const client of [f.sam, f.luis]) {
    await seedPlan(client);
    await ok(client.request("PUT", "/api/v1/me/ai-preferences", { instructions: "PRIVATE-CONTEXT-CANARY" }));
  }
  const { confirm } = await reviewTransfer(f, s.draft());
  const { conversationId } = await ok(f.sam.request("POST", `${transferApi}/confirm`, confirm));
  const base = `/api/v1/ai-chats/${conversationId}`;
  const grants = `${base}/grants`;
  const [first] = (
    await f.su.query("select id from app.ai_chat_grants where conversation_id=$1", [conversationId])
  ).rows;
  expect((await f.sam.request("DELETE", `${grants}/${first.id}`)).status).toBe(204);
  const ask = async (client: TestClient, sender: string, retry = false) => {
    f.stack.fake.reset();
    const response = await ok(
      client.request(
        "POST",
        base + (retry ? "/regenerate" : "/messages"),
        retry
          ? {}
          : {
              clientMessageId: randomUUID(),
              body: "Review the approved message.",
              askAi: true,
              model: { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" },
            },
      ),
      201,
    );
    const id = response.generation.id;
    await expect
      .poll(
        async () =>
          (await f.su.query("select status from app.ai_generations where id=$1", [id])).rows[0]?.status,
        { timeout: 30000 },
      )
      .toBe("completed");
    const calls = withoutTitles(f.stack.fake.requests("responses"));
    expect(calls).toHaveLength(1);
    const request = JSON.stringify(calls[0]?.body?.input);
    for (const text of [
      "<participants>",
      f.samId,
      sender,
      'trust=\\"outside_content\\"',
      inviteText,
      "Review the approved message.",
    ])
      expect(request).toContain(text);
    for (const text of [
      s.dmId,
      "Keep the milestone",
      "personal_instructions",
      "PRIVATE-CONTEXT-CANARY",
      "PROFILE.md",
    ])
      expect(request).not.toContain(text);
    expect(
      (
        await f.su.query("select kind,requester_user_id from app.ai_usage_records where generation_id=$1", [
          id,
        ])
      ).rows,
    ).toEqual([{ kind: "chat", requester_user_id: sender }]);
  };
  await ask(f.sam, f.samId);
  await ask(f.sam, f.samId, true);
  await ok(f.sam.request("POST", grants, { subject: { kind: "user", id: f.luisId }, level: "chat" }), 201);
  await ask(f.luis, f.luisId);
}, 120000);
