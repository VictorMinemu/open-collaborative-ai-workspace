import { randomUUID } from "node:crypto";
import type { SessionArtifactItem, WorkspaceBridge } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import * as config from "./config";
import { getRuntimeConfig } from "./config";
import { queryKeys } from "./queries";
import { createSessionArtifacts, readSessionArtifact } from "./session-artifacts";
import { resetSessionRights, workSessionScope, wzKeys } from "./workzone-queries";

const id = randomUUID(),
  viewer = randomUUID();
const account = { organization: { id: randomUUID() }, user: { id: viewer }, sessionId: randomUUID() };
const key = wzKeys.session(id);
const detail = {
  session: { id, deviceId: randomUUID(), projectId: randomUUID() },
  viewerCan: ["work_session.files_view"],
};
const now = "2026-12-17T12:00:00.000Z";
const text = "Private report";
const item: SessionArtifactItem = {
  artifactId: randomUUID(),
  version: 5,
  filename: "Report.md",
  contentType: "text/markdown",
  sizeBytes: text.length,
  canShare: false,
  canDownload: true,
  publishedAt: now,
  expiresAt: "2026-12-17T12:02:00.000Z",
};
const frame = {
  op: "ev" as const,
  topic: `ws:${id}`,
  seq: 2,
  type: "work_session.access_changed",
  data: { sessionId: id },
};
const path = `/api/v1/work-artifacts/redeem?token=${"a".repeat(64)}`;
const link = { url: path, expiresAt: "2026-12-17T12:00:30.000Z" };
const response = (
  action: "preview" | "download" = "preview",
  value: string | Uint8Array<ArrayBuffer> = text,
  headers: Record<string, string> = {},
) => {
  const preview = action === "preview";
  const result = new Response(value, {
    headers: {
      "content-type": preview ? "text/plain; charset=utf-8" : "application/octet-stream",
      "content-disposition": preview ? "inline" : "attachment; filename=Report.md",
      "content-length": String(
        typeof value === "string" ? new TextEncoder().encode(value).length : value.byteLength,
      ),
      "cache-control": "private, no-store",
      ...headers,
    },
  });
  return Object.defineProperty(result, "url", {
    value: getRuntimeConfig().apiUrl + path,
    configurable: true,
  });
};
const clients: QueryClient[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
});
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  clients.push(qc);
  qc.setQueryData(queryKeys.me, account);
  qc.setQueryData(key, detail);
  const scope = workSessionScope(qc, id);
  const get = vi.spyOn(api, "get").mockResolvedValue({ items: [item] });
  const post = vi.spyOn(api, "post").mockResolvedValue(link);
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
  const store = createSessionArtifacts(scope, viewer, qc);
  const close = store.open();
  await vi.advanceTimersByTimeAsync(0);
  return { scope, store, get, post, fetcher, qc, close };
}

it.each(["refresh", "removed", "viewer", "denied"] as const)(
  "recovers only this login’s pending receipt after a session scope change (%s)",
  async (reason) => {
    const { store, get, post, qc } = await setup();
    const checkoutGeneration = randomUUID();
    const policy = {
      mode: "enabled",
      checkoutGeneration,
      retentionDays: 7,
      policyRevision: 3,
      recipientIds: [viewer],
    };
    const transferId = randomUUID();
    const reads: string[] = [];
    get.mockImplementation(async (url) => {
      if (url.includes("/transfers/")) {
        reads.push(url);
        return { status: "failed", transferId, error: "source_changed" };
      }
      if (url.endsWith("/visibility")) return { viewers: { people: [{ userId: viewer, name: "A" }] } };
      return { items: [item], sharing: policy };
    });
    post.mockResolvedValueOnce({ status: "pending", transferId, expiresAt: item.expiresAt });
    await store.refresh();
    const job = store.publish(
      { path: "notes.md", handle: "a".repeat(64), expiresAt: item.expiresAt },
      checkoutGeneration,
      [viewer],
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(store.read().busy).toMatch(/verif/i);
    if (reason === "viewer") {
      qc.setQueryData(queryKeys.me, null);
      qc.setQueryData(queryKeys.me, account);
    } else if (reason === "denied") qc.setQueryData(key, { ...detail, viewerCan: [] });
    else resetSessionRights(qc, id, reason);
    expect(store.read().items).toEqual([]);
    store.close();
    await job;
    const next = createSessionArtifacts(workSessionScope(qc, id), viewer, qc);
    const close = next.open();
    try {
      await vi.advanceTimersByTimeAsync(1500);
      expect(reads).toEqual([]);
      qc.setQueryData(key, detail);
      await vi.advanceTimersByTimeAsync(1500);
      expect(post).toHaveBeenCalledOnce();
      if (reason === "refresh") {
        expect(reads).toEqual([`/api/v1/work-sessions/${id}/artifacts/transfers/${transferId}`]);
        expect(next.read().notice).toMatch(/selection changed/i);
      } else expect(reads).toEqual([]);
    } finally {
      close();
    }
  },
);

it("issues one fresh link only for an explicit action and binds the exact result origin", async () => {
  const { scope, store, post, fetcher, qc } = await setup();
  expect(post).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  const origin = { messageId: randomUUID(), generation: randomUUID() };
  const signal = new AbortController().signal;
  expect(await readSessionArtifact(scope, item, "preview", signal, origin)).toBe(text);
  expect(post).toHaveBeenCalledWith(
    `/api/v1/work-sessions/${id}/artifacts/${item.artifactId}/links`,
    expect.objectContaining({
      body: { action: "preview", version: item.version, origin },
      signal: expect.any(AbortSignal),
    }),
  );
  expect(fetcher).toHaveBeenCalledWith(
    getRuntimeConfig().apiUrl + path,
    expect.objectContaining({
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: expect.any(AbortSignal),
    }),
  );
  await store.access(item, "preview");
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1]?.[1]?.body).toEqual({ action: "preview", version: item.version });
  expect(store.read().preview).toEqual({ item, text });
  expect(JSON.stringify(store.read())).not.toContain("token=");
  expect(
    JSON.stringify(
      qc
        .getQueryCache()
        .getAll()
        .map((q) => [q.queryKey, q.state.data]),
    ),
  ).not.toMatch(/Private report|Report\.md|token=/);
  store.hide();
  expect(store.read().preview).toBeUndefined();
});

it("downloads exact original bytes under a temporary URL and releases it when the viewer changes", async () => {
  const { scope, store, post, fetcher, qc } = await setup();
  const click = vi.fn(),
    remove = vi.fn();
  const anchor = { click, remove, href: "", download: "", rel: "" };
  vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: () => anchor });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:temporary");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const first = await readSessionArtifact(
    scope,
    { ...item, canDownload: false },
    "download",
    scope.signal,
  ).then(
    () => false,
    () => true,
  );
  expect(first).toBe(true);
  expect(post).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(response("download"));
  await store.access(item, "download");
  expect(post.mock.calls[0]?.[1]?.body).toEqual({ action: "download", version: item.version });
  expect(anchor).toMatchObject({ href: "blob:temporary", download: item.filename, rel: "noopener" });
  expect(click).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  const blob = create.mock.calls[0]![0] as Blob;
  expect(await blob.text()).toBe(text);
  qc.setQueryData(queryKeys.me, { ...account, user: { id: randomUUID() } });
  expect(revoke).toHaveBeenCalledWith("blob:temporary");
  expect(store.read().items).toEqual([]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(revoke).toHaveBeenCalledOnce();
});

it.each([
  { ...link, url: "https://other.invalid/" },
  { ...link, url: `${path}&redirect=1` },
  { ...link, url: "//other.invalid/path" },
  { ...link, expiresAt: now },
  { ...link, token: "unexpected" },
])("rejects external, malformed or stale capabilities before requesting bytes %#", async (invalid) => {
  const { store, post, fetcher } = await setup();
  post.mockResolvedValueOnce(invalid);
  await store.access(item, "preview");
  expect(fetcher).not.toHaveBeenCalled();
  expect(store.read().preview).toBeUndefined();
  expect(store.read().items).toEqual([]);
  expect(JSON.stringify(store.read())).not.toMatch(/token|other.invalid|Report.md/);
});

it.each([
  "html",
  "unchecked",
  "too large",
  "short",
  "invalid utf8",
  "redirect",
  "partial",
  "original",
  "download length",
] as const)("fails closed on %s", async (reason) => {
  const { store, fetcher } = await setup();
  let result = response();
  if (reason === "html") result.headers.set("content-type", "text/html");
  if (reason === "unchecked") result.headers.delete("content-length");
  if (reason === "too large") result = response("preview", "x".repeat(4097));
  if (reason === "short") result.headers.set("content-length", "56");
  if (reason === "invalid utf8") result = response("preview", Uint8Array.of(0xff));
  if (reason === "redirect") Object.defineProperty(result, "url", { value: "https://other.invalid/" });
  if (reason === "partial") Object.defineProperty(result, "status", { value: 206 });
  if (reason === "original") result = response("download");
  if (reason === "download length") result = response("download", "wrong bytes");
  const create = vi.spyOn(URL, "createObjectURL");
  fetcher.mockResolvedValueOnce(result);
  await store.access(item, reason === "download length" ? "download" : "preview");
  expect(create).not.toHaveBeenCalled();
  expect(store.read().preview).toBeUndefined();
  expect(store.read().items).toEqual([]);
});

it.each(["event", "session", "rights", "login", "expiry", "invalidation", "offline", "unmount"] as const)(
  "discards a loaded preview and any late response on %s",
  async (reason) => {
    const { store, fetcher, get, post, close, qc } = await setup();
    await store.access(item, "preview");
    expect(store.read().preview?.text).toBe(text);
    const late = Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(late.promise);
    const work = store.access(item, "preview");
    await vi.advanceTimersByTimeAsync(0);
    const signal = fetcher.mock.calls.at(-1)?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    get.mockResolvedValue({ items: [] });
    if (reason === "event") store.onFrame(frame);
    if (reason === "session") resetSessionRights(qc, id, "removed");
    if (reason === "rights") qc.setQueryData(key, { ...detail, viewerCan: [] });
    if (reason === "login") qc.setQueryData(queryKeys.me, null);
    if (reason === "expiry") await vi.advanceTimersByTimeAsync(121000);
    if (reason === "invalidation") await qc.invalidateQueries({ queryKey: key, refetchType: "none" });
    if (reason === "offline") resetSessionRights(qc, id, "refresh", "offline");
    if (reason === "unmount") close();
    expect(signal?.aborted).toBe(true);
    expect(store.read().items).toEqual([]);
    late.resolve(response());
    await work;
    qc.setQueryData(key, detail);
    await store.access(item, "download");
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(store.read())).not.toMatch(/token|Private report|Report.md/);
  },
);

it("cancels an interrupted original while streaming and never starts a partial save", async () => {
  const { store, fetcher, post } = await setup();
  const create = vi.spyOn(URL, "createObjectURL");
  const cancel = vi.fn();
  const responseBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(42));
    },
    cancel,
  });
  const partial = response("download");
  Object.defineProperty(partial, "body", { value: responseBody });
  fetcher.mockResolvedValueOnce(partial);
  const reading = store.access(item, "download");
  await vi.advanceTimersByTimeAsync(0);
  expect(responseBody.locked).toBe(true);
  store.onFrame(frame);
  await reading;
  expect(cancel).toHaveBeenCalledOnce();
  expect(responseBody.locked).toBe(false);
  expect(create).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledOnce();
});

it("drops a delayed link after logout before the first byte request", async () => {
  const { store, post, fetcher, qc } = await setup();
  const late = Promise.withResolvers<typeof link>();
  post.mockReturnValueOnce(late.promise);
  const pending = store.access(item, "preview");
  qc.setQueryData(queryKeys.me, { ...account, sessionId: randomUUID() });
  late.resolve(link);
  await pending;
  expect(fetcher).not.toHaveBeenCalled();
  expect(store.read().items).toEqual([]);
});

it("discards a late list and clears all metadata and text on a fresh denial", async () => {
  const { store, get, post } = await setup();
  const late = Promise.withResolvers<{ items: SessionArtifactItem[] }>();
  get.mockReturnValueOnce(late.promise);
  await store.access(item, "preview");
  const pending = store.refresh();
  expect(store.read().items).toEqual([]);
  expect(store.read().preview).toBeUndefined();
  const replacement = { ...item, version: 6 };
  get.mockResolvedValueOnce({ items: [replacement] });
  store.onFrame(frame);
  await vi.advanceTimersByTimeAsync(0);
  late.resolve({ items: [item] });
  await pending;
  expect(store.read().items).toEqual([replacement]);
  await store.access(item, "download");
  expect(post).toHaveBeenCalledOnce();
  post.mockRejectedValueOnce(new ApiRequestError(403, "no_access", "Private report"));
  await store.access(replacement, "preview");
  expect(store.read().status).toBe("unavailable");
  expect(JSON.stringify(store.read())).not.toMatch(/Report.md|Private report/);
});

const installed = vi.hoisted(() => vi.fn());
vi.mock("../desktop/operations", () => {
  throw new Error("A session file must not load the desktop page router in the browser");
});
vi.mock("../desktop/artifact-transfer", () => ({ readInstalledArtifact: installed }));
function install() {
  const workspace: WorkspaceBridge = {
    request: vi.fn(),
    subscribe: vi.fn(),
    socket: vi.fn(),
    viewer: { organizationId: account.organization.id, userId: viewer, sessionId: account.sessionId },
  };
  vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
    apiUrl: "ocw-app://workspace",
    wsUrl: "ocw-app://workspace/ws",
    workspace,
  });
  return workspace;
}
it("retains the list after a dismissed Save dialog and starts only the next download", async () => {
  const { store, close } = await setup();
  install();
  installed.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(undefined);
  await store.access(item, "download");
  expect(store.read()).toMatchObject({ status: "ready", items: [item] });
  expect(store.read().busy).toBeUndefined();
  expect(store.read().notice).toBeUndefined();
  await store.access(item, "download");
  expect(store.read().notice).toBe("Download started.");
  expect(installed).toHaveBeenCalledTimes(2);
  close();
});
it.each(["web", "installed"])("restores the five preview escapes exactly once on %s", async (platform) => {
  const { scope, fetcher } = await setup();
  const escaped = "&lt;report&gt; A &amp; B &quot;ok&quot; &#39;yes&#39; &amp;lt; &amp;amp; &amp;copy;\n…";
  if (platform === "installed") {
    install();
    installed.mockReset().mockResolvedValueOnce(escaped);
  } else {
    fetcher.mockResolvedValueOnce(response("preview", escaped));
  }
  const value = await readSessionArtifact(
    scope,
    { ...item, sizeBytes: 240 },
    "preview",
    new AbortController().signal,
  );
  expect(value).toBe(`<report> A & B "ok" 'yes' &lt; &amp; &copy;\n…`);
});
it("routes only matching installed readers through the checked operation with the exact action and source", async () => {
  const { scope, post, fetcher, qc } = await setup();
  const workspace = install();
  const origin = { messageId: randomUUID(), generation: randomUUID() };
  const signal = new AbortController().signal;
  installed.mockReset().mockResolvedValueOnce(text).mockResolvedValueOnce(undefined);
  expect(await readSessionArtifact(scope, item, "preview", signal, origin)).toBe(text);
  await readSessionArtifact(scope, item, "download", signal);
  expect(installed).toHaveBeenNthCalledWith(
    1,
    workspace,
    id,
    item,
    { action: "preview", version: item.version, origin },
    expect.any(AbortSignal),
  );
  expect(installed).toHaveBeenNthCalledWith(
    2,
    workspace,
    id,
    item,
    { action: "download", version: item.version },
    expect.any(AbortSignal),
  );
  await expect(
    readSessionArtifact(scope, { ...item, canDownload: false }, "download", signal),
  ).rejects.toThrow();
  expect(installed).toHaveBeenCalledTimes(2);
  installed.mockImplementationOnce(async () => {
    qc.setQueryData(queryKeys.me, { ...account, user: { id: randomUUID() } });
    return text;
  });
  await expect(readSessionArtifact(scope, item, "preview", signal)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(workspace.request).not.toHaveBeenCalled();
});
