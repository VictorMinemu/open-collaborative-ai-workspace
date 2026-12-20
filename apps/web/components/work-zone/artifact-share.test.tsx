import { randomUUID } from "node:crypto";
import type { SessionArtifactItem, SessionArtifactList, SessionArtifactSharing } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { createSessionArtifacts } from "@/lib/session-artifacts";
import { ArtifactAccess, ShareChoices } from "./artifact-share";

const id = randomUUID(),
  generation = randomUUID(),
  recipient = randomUUID(),
  second = randomUUID(),
  unrelated = randomUUID();
const person = { userId: recipient, name: "Sam" },
  twin = { userId: second, name: "Sam" };
const participants = [person, twin];
const roster = { viewers: { people: [...participants, { userId: unrelated, name: "Someone else" }] } };
const policy: SessionArtifactSharing = {
  mode: "encrypted_only",
  retentionDays: 7,
  policyRevision: 4,
  checkoutGeneration: generation,
  recipientIds: [recipient, second],
};
const url = `/api/v1/work-sessions/${id}/artifacts`;
const file = { path: "results/Notes.md", handle: "a".repeat(64), expiresAt: "2026-12-17T20:05:00.000Z" };
const transferId = randomUUID();
const pending = { status: "pending", transferId, expiresAt: "2026-12-17T20:00:10.000Z" };
const share = { shareId: randomUUID(), generation: 3, state: "active" as const, recipientId: recipient };
const item: SessionArtifactItem = {
  artifactId: randomUUID(),
  version: 3,
  filename: "Notes.md",
  contentType: "text/markdown",
  sizeBytes: 28,
  publishedAt: "2026-12-17T19:50:00.000Z",
  expiresAt: "2026-12-24T19:50:00.000Z",
  canShare: true,
  canDownload: false,
  shares: [share],
};
const success = { status: "published", transferId, artifactId: item.artifactId };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T20:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
async function setup(items: SessionArtifactItem[] = []) {
  const abort = new AbortController();
  const scope = {
    id,
    viewer: "member",
    generation: 1,
    login: 1,
    signal: abort.signal,
    current: () => !abort.signal.aborted,
  };
  let listing: SessionArtifactList = { items, sharing: policy };
  const get = vi
    .spyOn(api, "get")
    .mockImplementation(async (path) => (path.endsWith("/visibility") ? roster : listing));
  const post = vi.spyOn(api, "post").mockResolvedValue(pending);
  const del = vi.spyOn(api, "del").mockResolvedValue({ ...share, state: "revoked" });
  const store = createSessionArtifacts(scope);
  const close = store.open();
  await vi.advanceTimersByTimeAsync(0);
  return {
    store,
    abort,
    get,
    post,
    del,
    close,
    replace: (next: SessionArtifactList) => {
      listing = next;
    },
  };
}

it("names the reviewed copy, policy, retention and unambiguous recipients before confirmation", () => {
  const html = renderToStaticMarkup(
    <ShareChoices
      file={file}
      policy={policy}
      participants={participants}
      pending={false}
      confirm={() => {}}
      cancel={() => {}}
    />,
  );
  for (const text of [file.path, recipient, second, "7 days", "Encrypted", "Session files", "Confirm share"])
    expect(html).toContain(text);
  expect(html).not.toContain(file.handle);
  expect(html).toMatch(/disabled/);
  expect(html).not.toMatch(/checked=|download=|href=/);
});

it("invalidates a matching session event immediately and ignores unrelated frames", async () => {
  const { store, get, post, replace, close } = await setup([item]);
  try {
    const frame = {
      op: "ev" as const,
      topic: `ws:${id}`,
      seq: 1,
      type: "work_session.access_changed",
      data: { sessionId: id },
    };
    const reads = get.mock.calls.length;
    store.onFrame({ ...frame, topic: `ws:${unrelated}` });
    store.onFrame({ ...frame, data: { sessionId: unrelated } });
    expect(get).toHaveBeenCalledTimes(reads);
    replace({ items: [] });
    store.onFrame(frame);
    expect(store.read()).toEqual({ status: "loading", items: [], participants: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read().status).toBe("ready");
    expect(store.read().items).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("publishes only once for one selection, then checks the matching transfer until publication", async () => {
  const { store, get, post, close, replace } = await setup();
  try {
    expect(store.read().participants).toEqual(participants);
    expect(post).not.toHaveBeenCalled();
    const first = store.publish(file, generation, [recipient, second]);
    await store.publish(file, generation, [recipient]);
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        body: {
          operationId: expect.any(String),
          policyRevision: 4,
          recipientIds: [recipient, second],
          selection: { checkoutGeneration: generation, handle: file.handle },
        },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(store.read().busy).toMatch(/verif/i);
    expect(store.read().items).toEqual([]);
    get.mockResolvedValueOnce(pending).mockResolvedValueOnce(success);
    replace({ items: [item], sharing: policy });
    await vi.advanceTimersByTimeAsync(2500);
    await first;
    expect(get.mock.calls.some(([path]) => path === `${url}/transfers/${transferId}`)).toBe(true);
    expect(store.read().items).toEqual([item]);
    expect(store.read().notice).toMatch(/published/i);
    await store.publish(file, generation, [second]);
    expect(post).toHaveBeenCalledTimes(1);
  } finally {
    close();
  }
});

it("requires another review after a retention change during submission", async () => {
  const { store, post, replace, close } = await setup();
  try {
    post.mockImplementationOnce(async () => {
      replace({ items: [], sharing: { ...policy, policyRevision: 5, retentionDays: 90 } });
      throw new ApiRequestError(409, "artifact_policy_changed", "Policy changed");
    });
    const clear = vi.fn();
    await store.publish(file, generation, [recipient], clear);
    expect(store.read().policy).toMatchObject({ retentionDays: 90 });
    expect(store.read().notice).toMatch(/review.*again/i);
    expect(post).toHaveBeenCalledOnce();
    expect(clear).not.toHaveBeenCalled();
    post.mockResolvedValueOnce(success);
    await store.publish(file, generation, [recipient], clear);
    expect(post.mock.calls[1]?.[1]?.body).toMatchObject({ policyRevision: 5 });
    expect(clear).toHaveBeenCalledOnce();
  } finally {
    close();
  }
});

it.each([true, false])("resumes a pending transfer after another share changes, success %s", async (ok) => {
  const { store, post, get, replace, close } = await setup([item]);
  try {
    const first = store.publish(file, generation, [recipient]);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read().busy).toMatch(/verif/i);
    replace({ items: [], sharing: policy });
    store.onFrame({
      op: "ev",
      topic: `ws:${id}`,
      seq: 1,
      type: "work_session.access_changed",
      data: { sessionId: id },
    });
    expect(store.read().items).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read().busy).toMatch(/verif/i);
    get.mockResolvedValueOnce(ok ? success : { status: "failed", transferId, error: "source_changed" });
    if (ok) replace({ items: [item], sharing: policy });
    await vi.advanceTimersByTimeAsync(1500);
    await first;
    expect(get.mock.calls.some(([path]) => path === `${url}/transfers/${transferId}`)).toBe(true);
    expect(post).toHaveBeenCalledOnce();
    expect(store.read().items).toEqual(ok ? [item] : []);
    expect(store.read().notice).toMatch(ok ? /published/i : /selection changed/i);
    expect(store.read().busy).toBeUndefined();
  } finally {
    close();
  }
});

it("retries a failed status read after refreshing access without resubmitting the publication", async () => {
  const { store, post, get, close } = await setup();
  try {
    const first = store.publish(file, generation, [recipient]);
    await vi.advanceTimersByTimeAsync(0);
    get.mockRejectedValueOnce(new Error("Interrupted"));
    await vi.advanceTimersByTimeAsync(1100);
    await first;
    expect(store.read().status).toBe("failed");
    const retry = store.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read().busy).toMatch(/verif/i);
    get.mockResolvedValueOnce({ status: "failed", transferId, error: "source_changed" });
    await vi.advanceTimersByTimeAsync(1100);
    await retry;
    expect(store.read().notice).toMatch(/selection changed/i);
    expect(post).toHaveBeenCalledOnce();
  } finally {
    close();
  }
});

it("rechecks a review and refuses changed rights, stale choices and recipients outside the roster", async () => {
  const { store, post, replace, close } = await setup();
  try {
    await store.publish(file, generation, [unrelated]);
    await store.publish(file, randomUUID(), [recipient]);
    await store.publish({ ...file, expiresAt: new Date(0).toISOString() }, generation, [recipient]);
    await store.publish(file, generation, []);
    replace({ items: [], sharing: { ...policy, policyRevision: 5 } });
    await store.publish(file, generation, [recipient]);
    expect(post).not.toHaveBeenCalled();
    expect(store.read().notice).toMatch(/again|changed/i);
  } finally {
    close();
  }
});

it.each([
  { type: "ack", ok: true, commandId: randomUUID() },
  { status: "failed", error: "source_changed", transferId },
])("never turns an ACK or a changed source into publication %#", async (response) => {
  const { store, post, close } = await setup();
  try {
    post.mockResolvedValueOnce(response);
    await store.publish(file, generation, [recipient]);
    expect(store.read().items).toEqual([]);
    expect(store.read().notice).not.toMatch(/published/i);
    expect(store.read().notice).toMatch(/again|check/i);
    expect(post).toHaveBeenCalledOnce();
  } finally {
    close();
  }
});

it("bounds polling, never submits an implicit retry and rejects a different transfer", async () => {
  const { store, post, get, close } = await setup();
  try {
    const work = store.publish(file, generation, [recipient]);
    await vi.advanceTimersByTimeAsync(0);
    get.mockResolvedValueOnce({ ...success, transferId: randomUUID() });
    await vi.advanceTimersByTimeAsync(1100);
    await work;
    expect(store.read().notice).not.toMatch(/published/i);
    const other = store.publish({ ...file, handle: "b".repeat(64) }, generation, [recipient]);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 11; i++) get.mockResolvedValueOnce(pending);
    await vi.advanceTimersByTimeAsync(12_000);
    await other;
    expect(store.read().busy).toBeUndefined();
    expect(store.read().notice).not.toMatch(/published/i);
    expect(post).toHaveBeenCalledTimes(2);
  } finally {
    close();
  }
});

it("revokes the exact share, rotates a revoked generation, and reloads conflicts without optimistic writes", async () => {
  const { store, del, post, replace, close } = await setup([item]);
  try {
    const first = store.read().items[0]!;
    const html = renderToStaticMarkup(
      <ArtifactAccess item={first} participants={participants} pending={false} change={store.change} />,
    );
    expect(html).toContain("Manage access");
    const revoked = { ...share, state: "revoked" as const };
    replace({ items: [{ ...item, shares: [revoked] }], sharing: policy });
    await store.change(first, recipient, "revoke");
    const version = { version: 3, shareId: share.shareId, expectedGeneration: 3 };
    expect(del).toHaveBeenCalledWith(
      `${url}/${item.artifactId}/shares`,
      expect.objectContaining({ body: version }),
    );
    await store.change(first, recipient, "revoke");
    expect(del).toHaveBeenCalledOnce();
    const secondView = store.read().items[0]!;
    post.mockRejectedValueOnce(new ApiRequestError(409, "stale", "private detail"));
    await store.change(secondView, recipient, "grant");
    expect(post).toHaveBeenCalledWith(
      `${url}/${item.artifactId}/shares`,
      expect.objectContaining({ body: { ...version, recipientId: recipient } }),
    );
    expect(store.read().notice).toMatch(/changed/i);
    expect(store.read().notice).not.toContain("private detail");
    const current = store.read().items[0]!;
    post.mockResolvedValueOnce({
      shareId: randomUUID(),
      recipientId: second,
      generation: 1,
      state: "active",
    });
    await store.change(current, second, "grant");
    expect(post).toHaveBeenLastCalledWith(
      `${url}/${item.artifactId}/shares`,
      expect.objectContaining({
        body: { version: 3, recipientId: second, expectedGeneration: 0, shareId: null },
      }),
    );
  } finally {
    close();
  }
});
