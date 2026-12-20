import { EventTypes } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient, type QueryKey, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { approvalKeys, inboxKeys, onApprovalFrame } from "./approval-cache";
import { backgroundKey } from "./background-keys";
import { queryKeys } from "./queries";
import { onBootstrapFrame, onReviewAccessFrame } from "./realtime";

const id = "10000000-0000-4000-8000-000000000003";
const other = "10000000-0000-4000-8000-000000000004";
const vote = (seq: number): TopicFrame => ({
  op: "ev",
  topic: `user:${other}`,
  seq,
  type: EventTypes.approvalRequestUpdated,
  data: { id, status: "pending" },
});
const list = approvalKeys.list("decider", "pending");
const count = approvalKeys.countOf("tool.call");
const detail = approvalKeys.detail(id);
const inbox = inboxKeys.all;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function watch(client: QueryClient, key: QueryKey, cached = true) {
  const requests: AbortSignal[] = [];
  const earlier = Promise.withResolvers<string>();
  if (cached) client.setQueryData(key, "visible");
  const observer = new QueryObserver(client, {
    queryKey: key,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }) => {
      requests.push(signal);
      return !cached && requests.length === 1 ? earlier.promise : Promise.resolve("reloaded");
    },
  });
  const stop = observer.subscribe(() => {});
  return { requests, earlier, stop, value: () => observer.getCurrentResult().data };
}

it("refreshes each signed-in cache once when a frame reaches multiple readers", async () => {
  const clients = [new QueryClient(), new QueryClient()];
  const readers = clients.map((qc) => watch(qc, count));
  try {
    const update = vote(1);
    for (const qc of clients) {
      onApprovalFrame(qc, update);
      onApprovalFrame(qc, update);
    }
    await vi.advanceTimersByTimeAsync(110);
    for (const badge of readers) {
      expect(badge.requests).toHaveLength(1);
      expect(badge.value()).toBe("reloaded");
    }
  } finally {
    for (const reader of readers) reader.stop();
    for (const qc of clients) qc.clear();
  }
});

it("batches repeated pending votes for mounted lists, badges and the matching detail only", async () => {
  const qc = new QueryClient();
  const affected = [list, count, inbox, detail].map((key) => watch(qc, key));
  const untouched = watch(qc, approvalKeys.detail(other));
  const unopened = approvalKeys.list("requester", null);
  qc.setQueryData(unopened, "hidden");
  try {
    for (let i = 1; i <= 35; ++i) {
      const frame = vote(i);
      expect(onApprovalFrame(qc, frame)).toBe(id);
      expect(onApprovalFrame(qc, frame)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(3);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(affected.map((v) => v.requests.length)).toEqual([1, 1, 1, 1]);
    for (const view of affected) expect(view.value()).toBe("reloaded");
    expect(untouched.requests).toHaveLength(0);
    expect(qc.getQueryState(unopened)?.isInvalidated).toBe(true);
    expect(qc.getQueryData(unopened)).toBe("hidden");
  } finally {
    for (const view of [...affected, untouched]) view.stop();
    qc.clear();
  }
});

it("does not allow an older first response to mask the voter's update", async () => {
  const qc = new QueryClient();
  const views = [list, count, inbox, detail].map((key) => watch(qc, key, false));
  try {
    onApprovalFrame(qc, vote(1));
    for (const v of views) {
      expect(v.requests[0]?.aborted).toBe(true);
      v.earlier.resolve("stale");
    }
    await vi.advanceTimersByTimeAsync(0);
    for (const v of views) expect(v.value()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    for (const v of views) {
      expect(v.requests).toHaveLength(2);
      expect(v.value()).toBe("reloaded");
    }
  } finally {
    for (const view of views) {
      view.stop();
      view.earlier.resolve("");
    }
    qc.clear();
  }
});

it("refreshes during a continuous stream and after its final event", async () => {
  const qc = new QueryClient();
  const badge = watch(qc, count);
  try {
    for (let i = 1; i <= 27; ++i) {
      onApprovalFrame(qc, vote(i));
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(badge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(badge.requests).toHaveLength(2);
    expect(badge.value()).toBe("reloaded");
  } finally {
    badge.stop();
    qc.clear();
  }
});

it.each(["vote-first", "revocation-first"] as const)(
  "clears the viewer's summaries immediately with overlapping vote and access frames (%s)",
  async (order) => {
    const qc = new QueryClient();
    const keys = [count, list, inbox];
    const visible = keys.map((key) => watch(qc, key));
    const initial = watch(qc, detail, false);
    const revoke = () =>
      onReviewAccessFrame(qc, {
        op: "ev",
        topic: `org:${other}`,
        type: EventTypes.permissionRulesUpdated,
        seq: 1,
        data: {},
      });
    try {
      if (order === "vote-first") onApprovalFrame(qc, vote(1));
      revoke();
      for (const v of visible) expect(v.value()).toBeUndefined();
      if (order === "revocation-first") onApprovalFrame(qc, vote(1));
      expect(initial.requests[0]?.aborted).toBe(true);
      initial.earlier.resolve("stale");
      await vi.advanceTimersByTimeAsync(1);
      for (const view of [...visible, initial]) expect(view.value()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(300);
      for (const view of visible) {
        expect(view.requests).toHaveLength(1);
        expect(view.value()).toBe("reloaded");
      }
      expect(initial.requests).toHaveLength(2);
      expect(initial.value()).toBe("reloaded");
    } finally {
      initial.earlier.resolve("");
      for (const view of [...visible, initial]) view.stop();
      qc.clear();
    }
  },
);

it.each(["adaptive", "delegation"] as const)(
  "never restores a protected %s review while a vote overlaps the current access check",
  async (type) => {
    const qc = new QueryClient();
    const earlier = Promise.withResolvers<{ view: { type: string } }>();
    const snapshot = { view: { type } };
    qc.setQueryData(detail, snapshot);
    const calls: AbortSignal[] = [];
    const observer = new QueryObserver(qc, {
      queryKey: detail,
      staleTime: Infinity,
      retry: false,
      queryFn: async ({ signal }) => {
        calls.push(signal);
        if (calls.length === 1) return earlier.promise;
        throw new Error("no longer readable");
      },
    });
    const restored: string[] = [];
    const stop = observer.subscribe((result) => {
      if (result.isSuccess && !result.isFetching && !result.isPaused) restored.push(result.data.view.type);
    });
    try {
      // useReviewUpdates starts a protected refresh on live permission loss.
      const checking = observer.refetch();
      expect(observer.getCurrentResult().isFetching).toBe(true);
      for (let i = 1; i <= 35; i++) {
        onApprovalFrame(qc, vote(i));
        await vi.advanceTimersByTimeAsync(3);
      }
      earlier.resolve(snapshot);
      await checking;
      await vi.advanceTimersByTimeAsync(250);
      expect(restored).toEqual([]);
      expect(calls[0]?.aborted).toBe(true);
      expect(calls).toHaveLength(2);
      expect(observer.getCurrentResult().isError).toBe(true);
    } finally {
      stop();
      earlier.resolve(snapshot);
      qc.clear();
    }
  },
);

it("groups replayed votes for the visible card and linked task while keeping another viewer isolated", async () => {
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.me, { organization: { id }, user: { id: other } });
  const observed = [
    { key: ["chat", "card", id], data: { approval: { id } } },
    { key: backgroundKey(`${id}/${other}`, id, "tasks", "active"), data: { helpers: [{ approvalId: id }] } },
    { key: backgroundKey(`${id}/${id}`, id, "tasks", "active"), data: { helpers: [{ approvalId: id }] } },
    { key: ["chat", "card", other], data: { approval: { id: other } } },
  ].map(({ key, data }) => {
    qc.setQueryData(key, data);
    const read = vi.fn(async () => data);
    const observer = new QueryObserver(qc, { queryKey: key, staleTime: Infinity, queryFn: read });
    return { read, stop: observer.subscribe(() => {}) };
  });
  try {
    for (let i = 1; i <= 35; i++) {
      onBootstrapFrame(qc, vote(i));
      await vi.advanceTimersByTimeAsync(3);
    }
    await vi.advanceTimersByTimeAsync(250);
    expect(observed.map((row) => row.read.mock.calls.length)).toEqual([1, 1, 0, 0]);
  } finally {
    for (const row of observed) row.stop();
    qc.clear();
  }
});
