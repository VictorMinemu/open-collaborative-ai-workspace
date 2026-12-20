import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Access, Request } from "./identity";
import { loadApprovals, loadInbox } from "./inbox";

const owner = { sessionId: randomUUID(), organizationId: randomUUID(), userId: randomUUID() };
const approval = {
  id: randomUUID(),
  kind: "memory.write",
  mode: "server_apply",
  status: "pending",
  actionHash: "0".repeat(64),
  requestedBy: { agentId: null, userId: null, displayName: "A member" },
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  resultCode: null,
  viewerCan: ["decide"],
  headline: { title: "Review", requester: "A member", context: null, tags: [] },
};
const item = { type: "approval", approval, decision: "open", pointer: null };
const list = { items: [item], total: 103, byConversation: {} };
const notices = { items: [], nextCursor: "aGVsbG8" };
const access = (request: Request): Access => ({ owner, request, expiresAt: Date.now() + 60000 });

it("honors the bounded inbox total, omits hidden pointers, and follows only a returned cursor for that login and tab", async () => {
  const send = vi.fn<Request>(async (_, path) =>
    path === "/approvals-inbox"
      ? list
      : path.endsWith("/count")
        ? { unseen: 2 }
        : path.includes("cursor=")
          ? { items: [], nextCursor: null }
          : notices,
  );
  const input = access(send);
  const first = await loadInbox(input);
  expect(first.approvals).toHaveLength(1);
  expect(first.total).toBe(103);
  expect(first.unseen).toBe(2);
  expect(first.approvals[0]?.pointer).toBeNull();
  expect(first.next).toBeTruthy();
  const second = await loadInbox(input, "open", first.next);
  expect(second.next).toBeNull();
  expect(send).toHaveBeenCalledWith("GET", "/me/notices?tab=open&cursor=aGVsbG8");
  const n = send.mock.calls.length;
  await expect(loadInbox(input, "done", first.next)).rejects.toThrow();
  await expect(
    loadInbox({ ...input, owner: { ...owner, sessionId: randomUUID() } }, "open", first.next),
  ).rejects.toThrow();
  if (first.next) await expect(loadInbox(input, "open", { ...first.next })).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(n);
});
it("refuses duplicate items, inconsistent counts, a malformed continuation or another viewer’s question", async () => {
  for (const bad of [
    { ...list, items: [item, item] },
    { ...list, total: 0 },
    { ...list, items: [{ ...item, decision: "decide" }] },
    { ...list, items: [{ ...item, approval: { ...approval, status: "denied" } }] },
    {
      ...list,
      items: [
        {
          type: "question",
          question: {
            id: randomUUID(),
            agentId: randomUUID(),
            askedUserId: randomUUID(),
            question: "Choose",
            options: ["A", "B"],
            allowOther: false,
            state: "pending",
            answer: null,
            answeredBy: null,
            answeredAt: null,
            expiresAt: approval.expiresAt,
            canAnswer: true,
          },
          agent: { id: randomUUID(), name: "Bot", color: null, personal: false },
          pointer: null,
        },
      ],
    },
  ])
    await expect(loadApprovals(access(async () => bad))).rejects.toThrow();
  for (const nextCursor of ["", "../owner", "bad&cursor=other", "a".repeat(201)]) {
    await expect(
      loadInbox(
        access(async (_, path) =>
          path === "/approvals-inbox"
            ? list
            : path.endsWith("/count")
              ? { unseen: 0 }
              : { ...notices, nextCursor },
        ),
      ),
    ).rejects.toThrow();
  }
});
