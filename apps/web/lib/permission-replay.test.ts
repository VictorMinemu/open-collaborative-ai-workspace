import { EventTypes } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient, type QueryKey, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { onPermissionFrame, permissionKeys, permissionsQuery, resyncPermissions } from "./permissions";
import { queryKeys } from "./queries";

const userId = "10000000-0000-4000-8000-000000000001";
const org = "10000000-0000-4000-8000-000000000002";
const event = (type: string, member = userId, seq = 1): TopicFrame => ({
  op: "ev",
  type,
  topic: `org:${org}`,
  seq,
  data: { userId: member },
});

afterEach(() => vi.unstubAllGlobals());

it("a permission this build does not know leaves the others in place", async () => {
  const body = { role: "admin", permissions: ["work_session.read", "later.permission"] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(body)),
  );
  const qc = new QueryClient();
  await expect(qc.fetchQuery(permissionsQuery)).resolves.toMatchObject({
    permissions: ["work_session.read"],
  });
  qc.clear();
});

it("scans approval summaries only once per permission frame, even with many readers", () => {
  vi.useFakeTimers();
  const qc = new QueryClient();
  const scans = vi.spyOn(qc.getQueryCache(), "findAll");
  try {
    const frame = event(EventTypes.permissionRulesUpdated);
    onPermissionFrame(qc, userId, frame);
    const once = scans.mock.calls.length;
    expect(once).toBeGreaterThan(0);
    for (let i = 0; i < 35; i++) onPermissionFrame(qc, userId, frame);
    expect(scans).toHaveBeenCalledTimes(once);
    onPermissionFrame(qc, userId, event(EventTypes.permissionRulesUpdated, userId, 2));
    expect(scans).toHaveBeenCalledTimes(once * 2);
  } finally {
    scans.mockRestore();
    qc.clear();
    vi.useRealTimers();
  }
});

// Hold a real QueryObserver read across the change. The transport deliberately
// completes even after cancellation, as it can when a response has already arrived.
async function delayed(key: QueryKey, refresh: (qc: QueryClient) => void, seeded = true) {
  const qc = new QueryClient();
  const old = Promise.withResolvers<string>();
  const current = Promise.withResolvers<string>();
  if (seeded) qc.setQueryData(key, "visible draft");
  const signals: AbortSignal[] = [];
  const observer = new QueryObserver(qc, {
    queryKey: key,
    queryFn: ({ signal }) => {
      signals.push(signal);
      return signals.length === 1 ? old.promise : current.promise;
    },
    retry: false,
    refetchOnMount: "always",
  });
  const stop = observer.subscribe(() => {});
  try {
    expect(signals).toHaveLength(1);
    for (let i = 0; i < 8; i++) refresh(qc);
    expect(signals[0]?.aborted).toBe(true);
    await expect.poll(() => signals.length).toBe(2);
    expect(signals[1]?.aborted).toBe(false);
    if (seeded) expect(observer.getCurrentResult().data).toBe("visible draft");
    current.resolve("reduced");
    await expect.poll(() => qc.getQueryData(key)).toBe("reduced");
    old.resolve("elevated");
    await old.promise;
    expect(observer.getCurrentResult().data).toBe("reduced");
  } finally {
    stop();
    qc.clear();
    old.resolve("");
    current.resolve("");
  }
}

it.each([EventTypes.permissionRulesUpdated, EventTypes.unitsUpdated, EventTypes.memberUpdated])(
  "replaces a pending permissions read once across all readers of %s",
  async (type) => {
    const frame = event(type);
    await delayed(permissionKeys.mine, (qc) => onPermissionFrame(qc, userId, frame));
  },
);

it("replaces a first load even if the permissions cache has no data yet", async () => {
  const frame = event(EventTypes.permissionRulesUpdated);
  await delayed(permissionKeys.mine, (qc) => onPermissionFrame(qc, userId, frame), false);
});

it("refreshes the current member's role without joining the previous profile read", async () => {
  const frame = event(EventTypes.memberUpdated);
  await delayed(queryKeys.me, (qc) => onPermissionFrame(qc, userId, frame));
});

it("rechecks permissions and role across a missed interval", async () => {
  await delayed(permissionKeys.mine, resyncPermissions);
  await delayed(queryKeys.me, resyncPermissions);
});

it("keeps edits mounted and ignores another member's profile without skipping the next change", async () => {
  vi.useFakeTimers();
  const qc = new QueryClient();
  const permissions = permissionKeys.mine;
  const signals: AbortSignal[] = [];
  qc.setQueryData(permissions, "previous");
  qc.setQueryData(queryKeys.me, "me");
  const observer = new QueryObserver(qc, {
    queryKey: permissions,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      signals.push(signal);
      return "fresh";
    },
  });
  const stop = observer.subscribe(() => {});
  try {
    onPermissionFrame(qc, userId, event(EventTypes.memberUpdated, org));
    expect(signals).toHaveLength(0);
    const first = event(EventTypes.permissionRulesUpdated, userId, 2);
    const next = event(EventTypes.unitsUpdated, userId, 3);
    for (const frame of [first, first]) onPermissionFrame(qc, userId, frame);
    vi.advanceTimersByTime(100);
    expect(signals).toHaveLength(1);
    for (const frame of [next, next]) onPermissionFrame(qc, userId, frame);
    expect(signals[0]?.aborted).toBe(true);
    vi.advanceTimersByTime(100);
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(qc.getQueryState(queryKeys.me)?.isInvalidated).toBe(false);
    expect(qc.getQueryData(permissions)).toBe("previous");
  } finally {
    stop();
    qc.clear();
    vi.useRealTimers();
  }
});

it("cancels at the first replay event and batches distinct frames across separate browser tasks", async () => {
  vi.useFakeTimers();
  const qc = new QueryClient();
  const signals: AbortSignal[] = [];
  const old = Promise.withResolvers<string>();
  const next = Promise.withResolvers<string>();
  const observer = new QueryObserver(qc, {
    queryKey: permissionKeys.mine,
    queryFn: ({ signal }) => {
      signals.push(signal);
      return signals.length === 1 ? old.promise : next.promise;
    },
    retry: false,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  try {
    for (let i = 1; i <= 35; ++i) {
      const frame = event(EventTypes.unitsUpdated, userId, i);
      onPermissionFrame(qc, userId, frame);
      expect(signals[0]?.aborted).toBe(true);
      expect(qc.getQueryState(permissionKeys.mine)?.isInvalidated).toBe(true);
      if (i === 1) old.resolve("stale");
      await vi.advanceTimersByTimeAsync(3);
      expect(qc.getQueryData(permissionKeys.mine)).toBeUndefined();
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(signals).toHaveLength(2);
    next.resolve("current");
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe("current");
  } finally {
    stop();
    qc.clear();
    old.resolve("");
    next.resolve("");
    vi.useRealTimers();
  }
});

it("does not refresh a new sign-in when the last account has a queued permissions check", async () => {
  vi.useFakeTimers();
  const qc = new QueryClient();
  const queryKey = permissionKeys.mine;
  const queryFn = vi.fn(async () => "refreshed");
  qc.setQueryData(queryKey, "former");
  const old = new QueryObserver(qc, { queryKey, queryFn, staleTime: Infinity });
  const release = old.subscribe(() => {});
  let stop: (() => void) | undefined;
  try {
    onPermissionFrame(qc, userId, event(EventTypes.permissionRulesUpdated));
    release();
    qc.clear();
    queryFn.mockClear();
    qc.setQueryData(queryKey, "new account");
    stop = new QueryObserver(qc, { queryKey, queryFn, staleTime: Infinity }).subscribe(() => {});
    await vi.advanceTimersByTimeAsync(800);
    expect(queryFn).not.toHaveBeenCalled();
    expect(qc.getQueryData(queryKey)).toBe("new account");
  } finally {
    stop?.();
    release();
    qc.clear();
    vi.useRealTimers();
  }
});
