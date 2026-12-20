import type { WorkSessionDetail, WorkSessionFileLookupResult } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import { queryKeys } from "./queries";
import { reduceLiveSession, watchSessionFileProof } from "./use-live-session";
import { createSessionFileLookup } from "./work-session-files";
import { resetSessionRights, workSessionScope, wzKeys } from "./workzone-queries";

const id = "0b204245-5b4a-4159-a378-0a8bcf9a4026";
const generation = "81204245-5b4a-4159-a378-0a8bcf9a4026";
const other = "90204245-5b4a-4159-a378-0a8bcf9a4026";
const account = { organization: { id: "one" }, user: { id: "first" }, sessionId: "sign-in" };
const session = { id, deviceId: "device", projectId: "project", status: "idle", deviceOnline: true };
const proof = { sessionFiles: true, promptFileRefs: true, checkoutGeneration: generation } as const;
const detail = { session, fileAccess: proof, viewerCan: ["work_session.prompt"] };
const key = wzKeys.session(id);
const first = { handle: "a".repeat(64), path: "docs/first.md", expiresAt: "2026-12-16T12:04:00.000Z" };
const later = { ...first, handle: "b".repeat(64), path: "docs/later.md" };
const result = (...files: WorkSessionFileLookupResult["files"]) => ({ files, truncated: false });
const clients: QueryClient[] = [];
function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  clients.push(qc);
  qc.setQueryData(queryKeys.me, account);
  qc.setQueryData(key, detail);
  const scope = workSessionScope(qc, id);
  const lookup = createSessionFileLookup(scope, generation, (close) =>
    watchSessionFileProof(qc, scope, generation, true, close),
  );
  const close = lookup.open();
  const request = vi.spyOn(api, "post");
  const search = async (prefix = "docs/") => {
    lookup.change(prefix);
    await vi.advanceTimersByTimeAsync(300);
  };
  return { qc, scope, lookup, close, request, search };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));
});
afterEach(() => {
  for (const qc of clients.splice(0)) qc.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("checkout file choices", () => {
  it("drops private queued references before a stale queue read can restore them", () => {
    const held = {
      ...detail,
      session: { ...session, queueRevision: 3 },
      prompts: [
        {
          id: "queued",
          status: "queued",
          attachments: [],
          hostFileRefs: {
            checkoutGeneration: generation,
            files: [{ path: first.path, expiresAt: first.expiresAt }],
          },
        },
      ],
      approvals: [],
      events: [],
      lastSeq: 5,
    } as unknown as WorkSessionDetail;
    const initial = reduceLiveSession(null, { kind: "reset", detail: held });
    expect(initial?.prompts[0]?.hostFileRefs).toBeDefined();
    for (const reason of ["clear-private", "disconnect"] as const) {
      expect(reduceLiveSession(initial, { kind: reason })?.prompts[0]).not.toHaveProperty("hostFileRefs");
    }
    for (const fileAccess of [
      undefined,
      { ...proof, promptFileRefs: false },
      { ...proof, checkoutGeneration: other },
    ]) {
      for (const queueRevision of [2, 3]) {
        const response = { ...held, session: { ...held.session, queueRevision }, fileAccess };
        const next = reduceLiveSession(initial, { kind: "reset", detail: response });
        expect(next?.prompts[0]).not.toHaveProperty("hostFileRefs");
      }
    }
  });

  it("discards a held search before replacement and never lets it replace a newer result", async () => {
    const { lookup, request, search } = setup();
    const pending = Promise.withResolvers<WorkSessionFileLookupResult>();
    request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(result(later));
    await search("docs/f");
    await search("docs/l");
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(result(first));
    await vi.advanceTimersByTimeAsync(1);
    expect(lookup.read()).toEqual({ prefix: "docs/l", status: "ready", ...result(later) });
    await lookup.select(first.handle);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    "checkout",
    "missing",
    "project",
    "device",
    "offline",
    "reference",
    "prompt",
    "authority",
    "account",
    "organization",
    "logout",
    "dismissal",
  ] as const)("rejects a late exact response and cancels all actions on %s change", async (reason) => {
    const { lookup, qc, request, search, close } = setup();
    const pending = Promise.withResolvers<WorkSessionFileLookupResult>();
    request.mockResolvedValueOnce(result(first)).mockReturnValueOnce(pending.promise);
    await search();
    const selected = lookup.select(first.handle);
    expect(lookup.read().status).toBe("checking");
    if (reason === "checkout")
      qc.setQueryData(key, { ...detail, fileAccess: { ...proof, checkoutGeneration: other } });
    if (reason === "missing") qc.setQueryData(key, { ...detail, fileAccess: undefined });
    if (reason === "project")
      qc.setQueryData(key, { ...detail, session: { ...session, projectId: "another" } });
    if (reason === "device")
      qc.setQueryData(key, { ...detail, session: { ...session, deviceId: "another" } });
    if (reason === "offline")
      qc.setQueryData(key, { ...detail, session: { ...session, deviceOnline: false } });
    if (reason === "reference")
      qc.setQueryData(key, { ...detail, fileAccess: { ...proof, promptFileRefs: false } });
    if (reason === "prompt") qc.setQueryData(key, { ...detail, viewerCan: [] });
    if (reason === "authority") resetSessionRights(qc, id, "removed");
    if (reason === "account") qc.setQueryData(queryKeys.me, { ...account, user: { id: "other" } });
    if (reason === "organization")
      qc.setQueryData(queryKeys.me, { ...account, organization: { id: "other" } });
    if (reason === "logout") qc.removeQueries({ queryKey: queryKeys.me });
    if (reason === "dismissal") close();
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    pending.resolve(result(first));
    await selected;
    qc.setQueryData(key, detail);
    expect(lookup.read()).toEqual({ prefix: "", status: "idle" });
    await search();
    await lookup.select(first.handle);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("drops an already validated selection without changing a separately authorized checkout", async () => {
    const { lookup, request, qc, search, scope } = setup();
    request.mockResolvedValue(result(first));
    await search();
    await lookup.select(first.handle);
    expect(lookup.read().status).toBe("selected");
    qc.setQueryData(wzKeys.session(other), detail);
    expect(lookup.read().status).toBe("selected");
    qc.setQueryData(key, { ...detail, fileAccess: { ...proof, checkoutGeneration: other } });
    expect(lookup.read()).toEqual({ status: "idle", prefix: "" });
    expect(scope.current()).toBe(true);
  });

  it("rejects absolute or ambiguous input, mismatched results, duplicate handles and a renamed exact response", async () => {
    const { lookup, request, search } = setup();
    for (const prefix of ["/private/example", "../docs", "C:\\Documents", "d".repeat(257)])
      await search(prefix);
    expect(request).not.toHaveBeenCalled();
    for (const bad of [
      result({ ...first, path: "other/name.md" }),
      result({ ...first, path: "docs/../private.md" }),
      result(first, { ...later, handle: first.handle }),
      result({ ...first, handle: "bad" }),
    ]) {
      request.mockResolvedValueOnce(bad);
      await search();
      expect(lookup.read().status).toBe("unavailable");
      expect(lookup.read()).not.toHaveProperty("files");
    }
    request
      .mockResolvedValueOnce(result(first))
      .mockResolvedValueOnce(result({ ...first, path: "docs/renamed.md" }));
    await search(first.path);
    await lookup.select(first.handle);
    expect(lookup.read()).toEqual({ status: "unavailable", prefix: "" });
    expect(lookup.read()).not.toHaveProperty("file");
  });

  it("expires the private name and validation even if the host never answers", async () => {
    const { lookup, request, search } = setup();
    const pending = Promise.withResolvers<WorkSessionFileLookupResult>();
    request.mockResolvedValueOnce(result(first)).mockReturnValueOnce(pending.promise);
    await search(first.path);
    const validation = lookup.select(first.handle);
    await vi.advanceTimersByTimeAsync(240000);
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(lookup.read()).toEqual({ status: "expired", prefix: "" });
    pending.resolve(result(first));
    await validation;
    expect(lookup.read()).toEqual({ status: "expired", prefix: "" });
  });
  it("retries transient failure with a new request and stores no choices on the session", async () => {
    const { lookup, request, search, qc } = setup();
    request
      .mockRejectedValueOnce(new ApiRequestError(503, "unavailable", "ignored"))
      .mockResolvedValueOnce(result(first))
      .mockResolvedValueOnce(result(first));
    await search();
    expect(lookup.read()).toEqual({ status: "unavailable", prefix: "docs/" });
    lookup.retry();
    await vi.advanceTimersByTimeAsync(300);
    await lookup.select(first.handle);
    expect(lookup.read().status).toBe("selected");
    expect(request).toHaveBeenCalledTimes(3);
    expect(qc.getQueryData(key)).toEqual(detail);
    expect(qc.getQueryCache().getAll()).toHaveLength(2);
  });
  it("drops names on expiry, refusal and missing authority without fetching a replacement", async () => {
    const { lookup, request, search } = setup();
    request.mockResolvedValueOnce(result(first)).mockResolvedValueOnce(result(first));
    await search();
    await lookup.select(first.handle);
    await vi.advanceTimersByTimeAsync(240000);
    expect(lookup.read()).toEqual({ status: "expired", prefix: "" });
    request.mockRejectedValueOnce(new ApiRequestError(403, "forbidden", "ignored"));
    await search(first.path);
    expect(lookup.read()).toEqual({ status: "refused", prefix: "" });
    expect(request).toHaveBeenCalledTimes(3);
  });
});
