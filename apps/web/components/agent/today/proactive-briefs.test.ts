import {
  BRIEF_REQUEST,
  type CoordinationCase,
  type CreateAgentChatRequest,
  type PreparationStatus,
} from "@ocw/contracts";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { activateBriefs, briefKey, dispatchBriefs } from "./proactive-briefs";

function fixture() {
  const qc = new QueryClient();
  const key = briefKey("org/me", "me", "agent");
  const item: CoordinationCase = {
    id: "one",
    recipientId: "me",
    senderId: "sender",
    version: 1,
    state: "requested",
    kind: "request",
    subject: "Check delivery",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    events: [],
    dueAt: null,
  };
  const grant: PreparationStatus = {
    window: { id: "window", agentId: "agent" },
    active: false,
    remaining: 0,
    expiresAt: new Date(Date.now() + 30000).toISOString(),
    briefs: [{ caseId: item.id, version: 1, preparedAt: item.createdAt, deadline: "missing" }],
  };
  const create = vi.fn(async (_request: CreateAgentChatRequest) => ({ chat: { id: "private" } }));
  const run = () => dispatchBriefs(qc, key, grant, [item], create);
  return { qc, key, item, grant, create, run };
}

it("uses an explicit in-session opt-in and starts the last eligible brief exactly once on remount", async () => {
  const { qc, key, grant, create, run } = fixture();
  await run();
  expect(create).not.toHaveBeenCalled();
  expect(activateBriefs(qc, key, grant)).toBe(true);
  await Promise.all([run(), run()]);
  await run();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({
    mentions: [],
    body: BRIEF_REQUEST,
    clientMessageId: expect.any(String),
    caseRef: { id: "one", version: 1, preparationId: "window" },
  });
  expect(qc.getQueryData(key)).toMatchObject({ turns: { one: { chatId: "private" } } });
  expect(JSON.stringify(qc.getQueryData(key))).not.toContain("Check delivery");
  qc.clear();
  await run();
  expect(create).toHaveBeenCalledTimes(1);
});

it("refuses a notice, stale revision, wrong recipient, disabled session, different window or expired preparation", async () => {
  const { qc, key, item, grant, create, run } = fixture();
  const other = briefKey("org/me", "me", "other");
  expect(activateBriefs(qc, other, grant)).toBe(false);
  activateBriefs(qc, key, grant);
  for (const change of [
    { kind: "notice" },
    { state: "accepted" },
    { recipientId: "sender" },
    { version: 2 },
    { id: "another" },
  ] as const)
    await dispatchBriefs(qc, key, grant, [{ ...item, ...change }], create);
  for (const k of [other, briefKey("org/sam", "sam", "agent"), briefKey("other/me", "me", "agent")])
    await dispatchBriefs(qc, k, grant, [item], create);
  await dispatchBriefs(qc, key, { ...grant, window: { id: "new", agentId: "agent" } }, [item], create);
  await dispatchBriefs(qc, key, { ...grant, expiresAt: new Date(0).toISOString() }, [item], create);
  qc.setQueryData(key, null);
  await run();
  expect(create).not.toHaveBeenCalled();
  qc.clear();
});

it("does not loop after failure or restore a revoked opt-in after a late result", async () => {
  const { qc, key, grant, create, run } = fixture();
  activateBriefs(qc, key, grant);
  create.mockRejectedValueOnce(new Error("offline"));
  await run();
  await run();
  expect(create).toHaveBeenCalledTimes(1);
  expect(qc.getQueryData(key)).toMatchObject({ turns: { one: "failed" } });
  qc.setQueryData(key, null);
  activateBriefs(qc, key, grant);
  const result = run();
  qc.setQueryData(key, null);
  await result;
  expect(qc.getQueryData(key)).toBeNull();
  qc.clear();
});

it("never queues model work offline for replay after consent can be withdrawn", async () => {
  const { qc, key, grant, create, run } = fixture();
  activateBriefs(qc, key, grant);
  onlineManager.setOnline(false);
  try {
    await run();
    expect(create).not.toHaveBeenCalled();
  } finally {
    onlineManager.setOnline(true);
    qc.clear();
  }
});
