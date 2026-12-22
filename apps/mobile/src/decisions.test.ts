import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { InboxItem } from "../../../packages/contracts/src/approvals-inbox";
import { decisionMessage, handoffReview, reviewDecision, submitDecision } from "./decisions";
import { type Access, MobileError, type Request } from "./identity";

import { approvalLine } from "./presentation";

const owner = { sessionId: randomUUID(), organizationId: randomUUID(), userId: randomUUID() };
const agent = randomUUID(),
  id = randomUUID(),
  cardId = randomUUID();
const pointer = {
  conversationId: randomUUID(),
  cardMessageId: cardId,
  route: "/chat/" + randomUUID(),
  where: { kind: "dm", name: "Private room" },
};
const now = new Date().toISOString(),
  later = new Date(Date.now() + 120000).toISOString();
const approval = {
  id,
  kind: "tool.call",
  mode: "grant",
  status: "pending",
  actionHash: "a".repeat(64),
  viewerCan: ["decide"],
  requestedBy: { agentId: agent, userId: owner.userId, displayName: "Sam" },
  createdAt: now,
  expiresAt: later,
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  resultCode: null,
  reusableScopes: ["hour"],
};
const row = { type: "approval", approval, decision: "inline", pointer: null };
const view = {
  type: "tool_call",
  title: "Post a note",
  tool: "post",
  source: { kind: "connector", name: "Test notes", account: "requester", keyName: null },
  target: "notes.invalid",
  preview: [],
  truncated: false,
  argumentsJson: '{"text":"Ready"}',
  argumentsBytes: 16,
  notices: { hiddenCharacters: false, maskedSecret: false },
  tainted: false,
  agent: { id: agent, displayName: "Scout" },
  requestedFor: { id: owner.userId, displayName: "Sam" },
  approverLabel: "Waiting for you",
  policy: null,
  audience: {
    origin: { kind: "dm", name: null },
    conversationReaders: 1,
    detailReaders: 1,
    messageRoute: null,
  },
  useBy: null,
  usedAt: null,
};
const baseCard = {
  version: 1,
  title: "Review",
  fields: [],
  status: "pending",
  actions: [],
  decision: null,
  updatedAt: now,
  platformOwned: true,
};
const link = {
  id,
  kind: "tool.call",
  actionHash: approval.actionHash,
  status: "pending",
  display: "exact",
  requestedForUserId: owner.userId,
  warnings: [],
};
const card = { ...baseCard, kind: "approval", viewerCan: ["decide"], approval: link };
const question = {
  id,
  agentId: agent,
  askedUserId: owner.userId,
  question: "Which note?",
  options: ["One", "Two"],
  allowOther: false,
  state: "pending",
  answer: null,
  answeredBy: null,
  answeredAt: null,
  expiresAt: later,
  canAnswer: true,
};
const ask = {
  type: "question",
  question,
  pointer,
  agent: { id: agent, name: "Scout", color: null, personal: true },
};
const asked = { ...baseCard, kind: "question", question };
const approve = { type: "approve", scope: "once" } as const;
const detail = { ...approval, view };
const linkPath = "/cards/" + cardId;
const approvalPath = "/approvals/" + id;

it("offers no phone operation on advanced requests and rechecks the live card route", async () => {
  for (const target of [pointer, null]) {
    const row = InboxItem.parse({
      type: "connection_request",
      request: { id, waitingCount: 2, openedAt: now, expiresAt: later },
      pointer: target,
    });
    const f = fixture(row);
    expect(approvalLine(row).title).toBe("Turn on advanced connections");
    const shown = await f.open();
    expect(shown).toMatchObject({ type: "connection_request", path: target?.route ?? null });
    await expect(submitDecision(f.access, shown, approve)).rejects.toThrow();
    expect(f.posts()).toEqual([]);
    if (target) expect(await handoffReview(f.access, await f.open())).toBe(target.route);
    else await expect(handoffReview(f.access, await f.open())).rejects.toThrow();
  }
});
function fixture(item: unknown = row) {
  const state: { item: unknown; detail: unknown; card: unknown; reply: unknown | (() => never) } = {
    item,
    detail,
    card,
    reply: { ...approval, status: "approved", viewerCan: [] },
  };
  const send = vi.fn<Request>(async (method, path) => {
    if (method === "POST") return typeof state.reply === "function" ? state.reply() : state.reply;
    if (path === "/approvals-inbox")
      return { items: state.item ? [state.item] : [], total: state.item ? 1 : 0, byConversation: {} };
    if (path === approvalPath) return state.detail;
    if (path === linkPath) return state.card;
    throw new MobileError("invalid");
  });
  const access: Access = { owner, expiresAt: Date.now() + 120000, request: send };
  return {
    state,
    access,
    send,
    open: () => reviewDecision(access, InboxItem.parse(item)),
    posts: () => send.mock.calls.filter(([m]) => m === "POST"),
  };
}

it("requires explicit current scope and one fresh human confirmation, even if two taps arrive together", async () => {
  const f = fixture();
  const shown = await f.open();
  expect(shown).toMatchObject({
    type: "approval",
    scopes: ["once", "hour"],
    detail: { view: { argumentsJson: view.argumentsJson } },
  });
  const choose = { type: "approve", scope: "hour" } as const;
  const first = submitDecision(f.access, shown, choose);
  await expect(submitDecision(f.access, shown, choose)).rejects.toMatchObject({ code: "changed" });
  expect(await first).toBe("approved");
  expect(f.posts()).toEqual([
    [
      "POST",
      approvalPath + "/decision",
      { outcome: "approved", scope: "hour", actionHash: approval.actionHash },
    ],
  ]);
  expect(f.send.mock.calls.filter(([, p]) => p === approvalPath)).toHaveLength(2);
});
it("refuses a broader grant, a rewritten review or a new session and never consumes another member's choice", async () => {
  const f = fixture();
  const shown = await f.open();
  await expect(submitDecision(f.access, shown, { type: "approve", scope: "always" })).rejects.toMatchObject({
    code: "invalid",
  });
  await expect(submitDecision(f.access, { ...(await f.open()) }, approve)).rejects.toMatchObject({
    code: "changed",
  });
  await expect(
    submitDecision({ ...f.access, owner: { ...owner, sessionId: randomUUID() } }, await f.open(), approve),
  ).rejects.toMatchObject({ code: "changed" });
  const mutated = await f.open();
  if (mutated.type !== "approval") throw Error("Missing review");
  mutated.detail.view.title = "Different action";
  await expect(submitDecision(f.access, mutated, approve)).rejects.toMatchObject({ code: "changed" });
  expect(f.posts()).toEqual([]);
});
it("invalidates the previous effect, requester, hash, audience, scope, quorum, approver or subagent even without a new action ID", async () => {
  for (const change of [
    { view: { ...view, argumentsJson: "{}" } },
    { requestedBy: { ...approval.requestedBy, userId: randomUUID() } },
    { actionHash: "b".repeat(64) },
    { view: { ...view, audience: { ...view.audience, detailReaders: 3 } } },
    { reusableScopes: [] },
    {
      quorum: {
        required: 1,
        completed: 0,
        groups: [{ required: 1, completed: 0 }],
        ownDecision: null,
        canDecide: true,
        state: "pending",
        amount: null,
      },
    },
    { view: { ...view, approverLabel: "A different person" } },
    { subagent: { id: randomUUID(), name: "Second" } },
    { viewerCan: [] },
  ]) {
    const f = fixture(),
      shown = await f.open();
    f.state.detail = { ...detail, ...change };
    await expect(submitDecision(f.access, shown, approve)).rejects.toBeInstanceOf(MobileError);
    expect(f.posts()).toEqual([]);
  }
});
it("only hands off open-only actions to a freshly verified owning screen, without sending a mutation or a conversation path", async () => {
  for (const item of [
    { ...row, decision: "open" },
    { ...row, approval: { ...approval, kind: "agent.delegate_change" } },
    { ...row, approval: { ...approval, kind: "work_zone.start" } },
  ]) {
    const f = fixture(item);
    const shown = await f.open();
    expect(shown).toEqual({ type: "handoff", path: approvalPath });
    expect(await handoffReview(f.access, shown)).toBe(approvalPath);
    await expect(submitDecision(f.access, shown, approve)).rejects.toBeInstanceOf(MobileError);
    const fresh = await f.open();
    f.state.item = null;
    await expect(handoffReview(f.access, fresh)).rejects.toMatchObject({ code: "missing" });
    expect(f.posts()).toEqual([]);
  }
});
it("requires a live platform card with matching exact hash and uses that card's one decision route", async () => {
  const f = fixture({ ...row, pointer });
  f.state.reply = { ...card, status: "failed", approval: { ...link, status: "denied" } };
  expect(await submitDecision(f.access, await f.open(), { type: "deny" })).toBe("denied");
  expect(f.posts()).toEqual([
    ["POST", linkPath + "/decision", { outcome: "denied", actionHash: approval.actionHash }],
  ]);
  for (const change of [
    { platformOwned: false },
    { viewerCan: [] },
    { approval: { ...link, actionHash: "d".repeat(64) } },
    { approval: { ...link, display: "review_only" } },
    { approval: { ...link, privateReview: true } },
  ]) {
    f.state.card = card;
    const current = await f.open();
    f.state.card = { ...card, ...change };
    await expect(submitDecision(f.access, current, approve)).rejects.toBeInstanceOf(MobileError);
  }
  expect(f.posts()).toHaveLength(1);
});
it("reconciles a lost response by a fresh read without replaying the mutation or claiming someone else's vote", async () => {
  for (const pending of [true, false]) {
    const f = fixture();
    f.state.reply = () => {
      if (!pending) f.state.item = null;
      throw new MobileError("offline");
    };
    const current = await f.open();
    expect(await submitDecision(f.access, current, approve)).toBe(pending ? "uncertain" : "closed");
    expect(f.send.mock.calls.at(-1)).toEqual(["GET", "/approvals-inbox"]);
    await expect(submitDecision(f.access, current, approve)).rejects.toBeInstanceOf(MobileError);
    expect(f.posts()).toHaveLength(1);
  }
});
it("binds question ID, current assignment, message, options and answer and handles an answer race", async () => {
  const f = fixture(ask);
  f.state.card = asked;
  const messageId = randomUUID();
  f.state.reply = {
    messageId,
    question: {
      ...question,
      state: "answered",
      answer: { option: 1, label: "Two", messageId },
      answeredBy: owner.userId,
      answeredAt: now,
      canAnswer: false,
    },
  };
  const answer = { type: "answer", answer: { option: 1 } } as const;
  expect(await submitDecision(f.access, await f.open(), answer)).toBe("answered");
  expect(f.posts()).toEqual([["POST", linkPath + "/answer", { option: 1 }]]);
  for (const value of [{ option: 2 }, { other: "Not allowed" }]) {
    await expect(
      submitDecision(f.access, await f.open(), { type: "answer", answer: value }),
    ).rejects.toMatchObject({ code: "invalid" });
  }
  const changed = await f.open();
  f.state.card = { ...asked, question: { ...question, options: ["Two", "One"] } };
  await expect(submitDecision(f.access, changed, answer)).rejects.toMatchObject({ code: "changed" });
  f.state.card = asked;
  f.state.reply = () => {
    f.state.item = null;
    f.state.card = {
      ...asked,
      question: {
        ...question,
        state: "answered",
        answer: { option: 0, label: "One", messageId },
        answeredBy: owner.userId,
        answeredAt: now,
        canAnswer: false,
      },
    };
    throw new MobileError("changed");
  };
  expect(decisionMessage(await submitDecision(f.access, await f.open(), answer))).toBe(
    "This question was already answered.",
  );
  expect(f.posts()).toHaveLength(2);
});

it("reports a pre-confirmation answer only for the current person's still-readable question without writing twice", async () => {
  const choice = { type: "answer", answer: { option: 1 } } as const;
  for (const availability of ["answered", "removed", "different", "another-person"]) {
    const f = fixture(ask);
    f.state.card = asked;
    const preview = await f.open();
    f.state.item = null;
    const answered = {
      ...question,
      id: availability === "different" ? randomUUID() : question.id,
      askedUserId: availability === "another-person" ? randomUUID() : owner.userId,
      state: "answered",
      answer: { option: 0, label: "One", messageId: randomUUID() },
      answeredBy: owner.userId,
      answeredAt: now,
      canAnswer: false,
    };
    f.state.card = { ...asked, question: answered };
    const current: Access = {
      ...f.access,
      request: async (method, path, body) => {
        if (availability === "removed" && path === linkPath) throw new MobileError("denied");
        return f.access.request(method, path, body);
      },
    };
    expect(await submitDecision(current, preview, choice)).toBe(
      availability === "answered" ? "already" : "closed",
    );
    await expect(submitDecision(f.access, preview, choice)).rejects.toMatchObject({ code: "changed" });
    expect(f.posts()).toEqual([]);
  }
});
