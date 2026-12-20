import {
  type ApprovalDetail,
  DELEGATION_INSTRUCTIONS,
  type DelegationReview,
  EventTypes,
  type QuorumProgress,
} from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ACTION_KINDS, approvalDetailOptions, approvalKeys } from "@/lib/approval-queries";
import { inboxKeys } from "@/lib/inbox-queries";
import { onBootstrapFrame, onBootstrapResync, onReviewAccessFrame } from "@/lib/realtime";
import { DelegatedChangeView, delegationOutcome } from "./delegated-change";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const person = { name: "Sam Lee", id: id(1) },
  actor = { name: "Cedar", id: id(2) };
const base = {
  targetId: id(3),
  actor,
  requester: person,
  unitId: id(4),
  scopeName: "Sales",
  expiresAt: "2028-01-03T10:00:00.000Z",
};
it.each([
  ["delegation", true],
  ["adaptive", true],
  ["fields", false],
] as const)("rechecks a cached %s review on return before showing protected details", (type, refresh) => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 15_000, refetchOnWindowFocus: false } },
  });
  const key: readonly unknown[] = approvalKeys.detail(id(5));
  client.setQueryData(key, { view: { type } });
  const observer = new QueryObserver(client, {
    ...approvalDetailOptions(id(5)),
    queryFn: async (): Promise<ApprovalDetail> => {
      throw new Error("Local review unavailable");
    },
    retry: false,
  });
  try {
    expect(observer.shouldFetchOnWindowFocus()).toBe(refresh);
    expect(observer.shouldFetchOnReconnect()).toBe(refresh);
    const unsubscribe = observer.subscribe(() => {});
    expect(observer.getCurrentResult().isFetching).toBe(refresh);
    unsubscribe();
  } finally {
    observer.destroy();
    client.clear();
  }
});

const listKey = approvalKeys.list("decider", "pending", ACTION_KINDS);
const authorityEvent = (type: string) => ({
  op: "ev" as const,
  type,
  topic: `org:${id(9)}`,
  seq: 1,
  data: { id: actor.id, userId: person.id, ruleId: id(10) },
});

it.each([
  EventTypes.permissionRulesUpdated,
  EventTypes.memberUpdated,
  EventTypes.unitsUpdated,
  EventTypes.agentUpdated,
  EventTypes.agentDeleted,
  "resync",
])("clears previously visible approval summaries on %s", (type) => {
  const client = new QueryClient();
  const keys = [
    listKey,
    approvalKeys.list("requester", null),
    approvalKeys.list("decider", null, "agent.delegate_change"),
    approvalKeys.countOf(ACTION_KINDS),
    inboxKeys.all,
  ];
  try {
    for (const key of keys) client.setQueryData(key, { name: person.name });
    client.setQueryData(["unrelated"], "unchanged");
    onBootstrapFrame(client, authorityEvent(EventTypes.messageCreated));
    for (const key of keys) expect(client.getQueryData(key)).toEqual({ name: person.name });
    if (type === "resync") onBootstrapResync(client);
    else onBootstrapFrame(client, authorityEvent(type));
    for (const key of keys) expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueryData(["unrelated"])).toBe("unchanged");
  } finally {
    client.clear();
  }
});

it("coalesces replayed access changes while removing visible summaries immediately", async () => {
  const client = new QueryClient();
  const signals: AbortSignal[] = [];
  client.setQueryData(listKey, [person.name]);
  const observer = new QueryObserver(client, {
    queryKey: listKey,
    refetchOnMount: false,
    queryFn: async ({ signal }) => {
      signals.push(signal);
      return [] as string[];
    },
  });
  const stop = observer.subscribe(() => {});
  try {
    expect(observer.getCurrentResult().data).toEqual([person.name]);
    for (let seq = 1; seq <= 12; seq++) {
      const frame = { ...authorityEvent(EventTypes.permissionRulesUpdated), seq };
      onReviewAccessFrame(client, frame);
      onReviewAccessFrame(client, frame);
      onBootstrapFrame(client, { ...frame, topic: `user:${person.id}` });
      expect(observer.getCurrentResult().data).toBeUndefined();
      await Promise.resolve();
    }
    await expect.poll(() => observer.getCurrentResult().data).toEqual([]);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
  } finally {
    stop();
    observer.destroy();
    client.clear();
  }
});

it("cancels a pending first detail when its review kind is still unknown", async () => {
  const client = new QueryClient();
  const key = approvalKeys.detail(id(7));
  const mounted = approvalKeys.detail(id(8));
  const visible = { view: { type: "delegation" } };
  client.setQueryData(mounted, visible);
  const mountedRead = Promise.withResolvers<typeof visible>();
  const mountedSignals: AbortSignal[] = [];
  const mountedObserver = new QueryObserver(client, {
    queryKey: mounted,
    refetchOnMount: "always",
    queryFn: ({ signal }) => {
      mountedSignals.push(signal);
      return mountedRead.promise;
    },
  });
  const stopMounted = mountedObserver.subscribe(() => {});
  const first = Promise.withResolvers<typeof visible>();
  const signals: AbortSignal[] = [];
  const refused = new Error("This review is no longer available");
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: ({ signal }) => {
      signals.push(signal);
      return signals.length === 1 ? first.promise : Promise.reject(refused);
    },
    retry: false,
  });
  const seen: (typeof visible)[] = [];
  const stop = observer.subscribe(({ data }) => {
    if (data) seen.push(data);
  });
  try {
    expect(observer.getCurrentResult().isLoading).toBe(true);
    onReviewAccessFrame(client, authorityEvent(EventTypes.permissionRulesUpdated));
    expect(signals[0]?.aborted).toBe(true);
    expect(client.getQueryData(mounted)).toEqual(visible);
    await expect.poll(() => observer.getCurrentResult().error).toBe(refused);
    first.resolve(visible);
    await first.promise;
    expect(signals).toHaveLength(2);
    expect(seen).toEqual([]);
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(observer.getCurrentResult().error).toBe(refused);
    expect(client.getQueryData(mounted)).toEqual(visible);
    expect(mountedSignals).toHaveLength(1);
    expect(mountedSignals[0]?.aborted).toBe(false);
  } finally {
    first.resolve(visible);
    mountedRead.resolve(visible);
    stopMounted();
    mountedObserver.destroy();
    stop();
    observer.destroy();
    client.clear();
  }
});

it("aborts an old approval list before a new authority check can be overwritten", async () => {
  const client = new QueryClient();
  const first = Promise.withResolvers<string[]>(),
    next = Promise.withResolvers<string[]>();
  const signals: AbortSignal[] = [];
  client.setQueryData(listKey, [person.name]);
  const observer = new QueryObserver(client, {
    queryKey: listKey,
    queryFn: ({ signal }) => {
      signals.push(signal);
      return signals.length === 1 ? first.promise : next.promise;
    },
    refetchOnMount: "always",
    retry: false,
  });
  const stop = observer.subscribe(() => {});
  try {
    expect(signals).toHaveLength(1);
    const frame = authorityEvent(EventTypes.permissionRulesUpdated);
    onBootstrapFrame(client, frame);
    expect(signals[0]?.aborted).toBe(true);
    onReviewAccessFrame(client, frame);
    expect(observer.getCurrentResult().data).toBeUndefined();
    await expect.poll(() => signals.length).toBe(2);
    next.resolve([]);
    await expect.poll(() => client.getQueryData(listKey)).toEqual([]);
    first.resolve([person.name]);
    await first.promise;
    expect(observer.getCurrentResult().data).toEqual([]);
  } finally {
    first.resolve([]);
    next.resolve([]);
    stop();
    observer.destroy();
    client.clear();
  }
});

it("spells out every reviewed default and keeps identities separate", () => {
  const review: DelegationReview = {
    ...base,
    change: {
      operation: "create",
      after: { name: "Atlas", description: null },
      owner: person,
      username: "atlas",
      modelProvider: "mock",
      modelId: "model",
      instructions: DELEGATION_INSTRUCTIONS,
      templateVersion: 1,
      status: "provisioning",
      capabilities: [],
    },
  };
  const markup = renderToStaticMarkup(<DelegatedChangeView review={review} />);
  for (const text of [
    "Cedar, acting on behalf of Sam Lee",
    "Create Atlas in Sales",
    "@atlas",
    "Owner",
    "mock",
    "model",
    DELEGATION_INSTRUCTIONS,
    "Provisioning",
    "Capabilities",
    "None",
  ])
    expect(markup).toContain(text);
  expect(markup).not.toContain(base.targetId);
  expect(markup).not.toContain(
    "Applying this edit ends all pairings for this team bot. Other pending edits cannot go ahead.",
  );
});
it("shows a full configuration diff and a removed value", () => {
  const review: DelegationReview = {
    ...base,
    change: {
      operation: "configure",
      username: "atlas-bot",
      unitName: "Sales",
      ownerAssignment: "requester",
      before: { name: "Atlas", description: "A  handbook" },
      after: { name: "Manual", description: null },
    },
  };
  const markup = renderToStaticMarkup(<DelegatedChangeView review={review} />);
  expect(markup).toContain(
    "Applying this edit ends all pairings for this team bot. Other pending edits cannot go ahead.",
  );
  expect(markup).toContain("@atlas-bot");
  expect(markup).toContain("Sales");
  expect(markup).toMatch(/Owner<\/dt>[^>]*<dd[^>]*>Sam Lee<\/dd>/);
  expect(markup).not.toContain(person.id);
  expect(markup).not.toContain(base.targetId);
  if (review.change.operation !== "configure") throw new Error("Expected the edited team bot");
  for (const [ownerAssignment, label] of [
    ["another_member", "Another member"],
    ["none", "No individual owner"],
  ] as const) {
    const other = renderToStaticMarkup(
      <DelegatedChangeView
        review={{ ...review, unitId: null, change: { ...review.change, unitName: null, ownerAssignment } }}
      />,
    );
    expect(other).toContain("This organization");
    expect(other).toContain(label);
    expect(other).not.toContain("Sales");
  }
  for (const text of ["Current", "Proposed", "Atlas", "Manual", "A  handbook", "Removed"])
    expect(markup).toContain(text);
});
it("keeps a recorded vote distinct from an applied action", () => {
  const quorum: QuorumProgress = {
    required: 2,
    completed: 0,
    groups: [{ required: 2, completed: 0 }],
    state: "pending",
    ownDecision: null,
    canDecide: false,
    amount: null,
    requesterConfirmation: { confirmed: true, canConfirm: false },
  };
  expect(delegationOutcome("pending", quorum)).toMatch(/recorded.*2 reviewers/);
  expect(
    delegationOutcome("pending", { ...quorum, ownDecision: "approved", requesterConfirmation: undefined }),
  ).not.toContain("Applied");
  expect(delegationOutcome("denied")).toBe("Rejected");
  expect(delegationOutcome("applied")).toBe("Applied");
  const completed: QuorumProgress = {
    ...quorum,
    completed: 2,
    groups: [{ required: 2, completed: 2 }],
    state: "applied",
  };
  expect(delegationOutcome("applied", completed)).toBe("Applied. You confirmed this change.");
  expect(
    delegationOutcome("applied", { ...completed, requesterConfirmation: undefined, ownDecision: "approved" }),
  ).toBe("Applied. You approved this change.");
  expect(delegationOutcome("applied", { ...completed, requesterConfirmation: undefined })).toBe("Applied");
  expect(delegationOutcome("failed")).toBe("Could not apply");
});
