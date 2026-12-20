import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { clearAdmissions, WorkLaunch } from "./work-admission";

function tab() {
  const data = new Map<string, string>();
  vi.stubGlobal("window", {
    sessionStorage: {
      get length() {
        return data.size;
      },
      key: (n: number) => [...data.keys()][n] ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
      removeItem: (k: string) => data.delete(k),
      getItem: (k: string) => data.get(k) ?? null,
    },
  });
  return data;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("recovers only the matching owner operation after reload, without another create", async () => {
  const values = tab();
  const operationId = randomUUID();
  WorkLaunch.begin("viewer", operationId);
  const receipt = { operationId, state: "activated", activeSessionId: randomUUID() };
  const recovered = WorkLaunch.resume("viewer")!;
  const read = vi
    .spyOn(api, "get")
    .mockResolvedValueOnce({ ...receipt, operationId: randomUUID() })
    .mockResolvedValueOnce(receipt);
  const create = vi.spyOn(api, "post");
  await expect(recovered.status(new AbortController().signal)).rejects.toThrow();
  expect([...values.values()]).toEqual([operationId]);
  expect(await recovered.status(new AbortController().signal)).toEqual(receipt);
  expect(read.mock.calls.map(([path]) => path)).toEqual(
    Array(2).fill(`/api/v1/work-admissions/by-operation/${operationId}`),
  );
  expect(recovered.canRetry(operationId)).toBe(false);
  expect(values.size).toBe(0);
  expect(create).not.toHaveBeenCalled();
});

it("discards a late owner receipt after the tab switches members", async () => {
  const values = tab();
  const operationId = randomUUID();
  WorkLaunch.begin("viewer", operationId);
  const original = WorkLaunch.resume("viewer")!;
  const reply = Promise.withResolvers<unknown>();
  const read = vi.spyOn(api, "get").mockReturnValueOnce(reply.promise);
  const pending = original.status(new AbortController().signal);
  expect(WorkLaunch.resume("other")).toBeNull();
  const next = WorkLaunch.begin("other", randomUUID());
  reply.resolve({ operationId, state: "activated", activeSessionId: randomUUID() });
  await expect(pending).rejects.toThrow();
  await expect(original.status(new AbortController().signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(1);
  expect([...values.values()]).toEqual([next.operationId]);
});

it("persists only the exact confirmed operation and cannot overwrite an older private admission", () => {
  const values = tab(),
    id = randomUUID();
  expect(() => WorkLaunch.begin("member", "invalid")).toThrow();
  expect(values.size).toBe(0);
  const launch = WorkLaunch.begin("member", id);
  expect(launch.operationId).toBe(id);
  expect([...values.values()]).toEqual([id]);
  expect(() => WorkLaunch.begin("member", randomUUID())).toThrow();
  expect(WorkLaunch.resume("member")?.operationId).toBe(id);
  clearAdmissions();
  expect(values.size).toBe(0);
});
it("keeps an unrelated admission intact when a reviewed start uses another scope", () => {
  const values = tab(),
    prior = WorkLaunch.begin("older");
  const current = WorkLaunch.begin("current", randomUUID());
  expect([...values.values()]).toEqual([prior.operationId, current.operationId]);
  current.forget();
  expect(WorkLaunch.resume("older")?.operationId).toBe(prior.operationId);
});
it("does not authorize a second creation from a recovered operation", () => {
  tab();
  const operationId = randomUUID();
  WorkLaunch.begin("member", operationId);
  const previous = WorkLaunch.resume("member");
  expect(previous?.operationId).toBe(operationId);
  expect(() => WorkLaunch.begin("member", operationId)).toThrow();
  expect(WorkLaunch.resume("member")?.operationId).toBe(operationId);
});

it("allows only the still-current confirmed operation to retry when its reply was lost", () => {
  const values = tab();
  const op = randomUUID();
  const launch = WorkLaunch.begin("viewer", op);
  expect(launch.canRetry(op)).toBe(true);
  expect(launch.canRetry(randomUUID())).toBe(false);
  const newer = WorkLaunch.begin("viewer");
  expect(launch.canRetry(op)).toBe(false);
  launch.forget();
  expect([...values.values()]).toEqual([newer.operationId]);
  clearAdmissions();
  expect(newer.canRetry(newer.operationId)).toBe(false);
});

it("refuses a changed deadline while allowing the same operation to recover its terminal state", () => {
  const values = tab();
  const launch = WorkLaunch.begin("viewer", randomUUID());
  const draft = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    state: "pending" as const,
    revision: 1,
    expiresAt: "2026-12-17T12:10:00.000Z",
  };
  launch.track(draft);
  const expired = {
    ...draft,
    state: "expired" as const,
    revision: 2,
    expiresAt: "2026-12-17T12:05:00.000Z",
  };
  expect(() => launch.track(expired)).toThrow("This request changed");
  expect([...values.values()]).toEqual([launch.operationId]);
  const recovered = WorkLaunch.resume("viewer");
  expect(recovered?.operationId).toBe(launch.operationId);
  recovered?.track(expired);
  expect(values.size).toBe(0);
  expect(WorkLaunch.resume("viewer")).toBeNull();
});

it("accepts expiry of the original request at its reviewed deadline", () => {
  const values = tab();
  const launch = WorkLaunch.begin("viewer", randomUUID());
  const draft = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    state: "pending" as const,
    revision: 1,
    expiresAt: "2026-12-17T12:10:00.000Z",
  };
  launch.track(draft);
  launch.track({ ...draft, state: "expired", revision: 2 });
  expect(values.size).toBe(0);
});
