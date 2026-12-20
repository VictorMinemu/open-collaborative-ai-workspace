import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runOneShot } from "./one-shot";
import { invocationFixture } from "./testing-invocation";
import { recordStandaloneUsage } from "./usage";

let f: Awaited<ReturnType<typeof invocationFixture>>;
beforeAll(async () => {
  f = await invocationFixture();
});
afterAll(async () => {
  await f?.stop();
});

const invoke = (producer: "digest" | "session_summary" | "agent_chat_title", executionKey: string) =>
  runOneShot(
    f.resolved,
    {
      purpose: producer === "digest" ? "digest_summary" : producer,
      rows: [
        {
          id: "summary",
          role: "user",
          body: "Example weekly plan",
          status: "sent",
          generationStatus: null,
          deleted: false,
        },
      ],
      viewer: { displayName: "", orgName: "", now: new Date() },
      chat: { instructions: "", usePersonalInstructions: false, humanMembers: 1 },
      personalInstructions: "",
      attachments: new Map(),
      maxContextTokens: 0,
    },
    {
      timeoutMs: 5000,
      billing: {
        core: f.core,
        organizationId: f.organizationId,
        userId: f.userId,
        producer,
        executionKey,
      },
    },
  );

for (const producer of ["digest", "session_summary", "agent_chat_title"] as const)
  it(`${producer} observes an actual call, then refuses repeated dispatch of the finished subject`, async () => {
    const executionKey = randomUUID();
    await invoke(producer, executionKey);
    const before = f.stack.fake.requests().length;
    await expect(invoke(producer, executionKey)).rejects.toThrow();
    expect(f.stack.fake.requests()).toHaveLength(before);
    expect(await f.receipts(executionKey)).toMatchObject([
      { kind: producer, subject_id: executionKey, state: "settled" },
    ]);
  });

it("keeps a completed legacy subject immutable without dispatch, even when no modern attempt exists", async () => {
  const subjectId = randomUUID();
  const prior = await f.core.db.withTenant({ organizationId: f.organizationId, userId: f.userId }, (tx) =>
    recordStandaloneUsage(tx, {
      subjectId,
      kind: "digest",
      model: f.resolved.ref,
      requesterUserId: f.userId,
      reported: { inputTokens: 71, outputTokens: 9, cachedInputTokens: 5, reasoningTokens: 1 },
      promptText: "",
      outputText: "",
    }),
  );
  const before = f.stack.fake.requests().length;
  const snapshot = async () =>
    (
      await f.su.query(
        "select id, requester_user_id, input_tokens, output_tokens from app.ai_usage_records where subject_id=$1",
        [subjectId],
      )
    ).rows;
  const original = await snapshot();
  expect(prior).toMatchObject({ inputTokens: 71, outputTokens: 9, estimated: false });
  expect(original).toEqual([
    { id: expect.any(String), requester_user_id: f.userId, input_tokens: 71, output_tokens: 9 },
  ]);
  await expect(invoke("digest", subjectId)).rejects.toThrow();
  expect(f.stack.fake.requests()).toHaveLength(before);
  expect(await f.receipts(subjectId)).toEqual([]);
  expect(await snapshot()).toEqual(original);
});
