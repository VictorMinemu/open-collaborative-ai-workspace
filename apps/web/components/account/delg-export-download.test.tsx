import { randomUUID } from "node:crypto";
import { INSTALLED_WORKSPACE_ORIGIN } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import * as runtime from "@/lib/config";
import { privateFormAction, requestDownload, savePersonalCopy } from "@/lib/personal-export-download";
import { cancelExport, chooseSources, currentExport, prepareExport } from "@/lib/personal-export-queries";

afterEach(() => vi.unstubAllGlobals());
const id = randomUUID(),
  receipt = `px1.${"A".repeat(43)}`;
it("accepts a configured first-party destination and a stable ID only", () => {
  const origin = "https://workspace.example.net";
  const expected = `${origin}/api/v1/me/exports/${id}/download`;
  expect(privateFormAction(origin, id)).toBe(expected);
  for (const invalid of [
    "file:///home/",
    "javascript:void(0)",
    "https://x@example.net",
    "https://example.net/?receipt=x",
    "https://example.net#x",
    "http://outside.invalid",
    "https://*.example.net",
    "https://example.net,other",
    "https://example.net;",
    "https://example.net/extra",
  ])
    expect(() => privateFormAction(invalid, id)).toThrow();
  for (const invalid of ["..", receipt, `${id}/extra`])
    expect(() => privateFormAction(origin, invalid)).toThrow();
});
it("requests a new receipt with no store or redirect and passes it directly to one submission", async () => {
  const deliver = vi.fn(),
    signal = AbortSignal.timeout(3000);
  const fetch = vi.fn(async () =>
    Response.json({ receipt, expiresAt: new Date(Date.now() + 30_000).toISOString() }),
  );
  vi.stubGlobal("fetch", fetch);
  await requestDownload(id, signal, deliver);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `http://localhost:4000/api/v1/me/exports/${id}/receipt`,
    expect.objectContaining({
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal,
      body: "{}",
    }),
  );
  expect(deliver.mock.calls.length).toBe(1);
  expect(deliver.mock.calls[0]?.[0]).toBe(`http://localhost:4000/api/v1/me/exports/${id}/download`);
  expect(deliver.mock.calls[0]?.[1] === receipt).toBe(true);
});
it("does not submit a stale, rejected, malformed or aborted receipt and never repeats on error", async () => {
  for (const result of [
    new Response(null, { status: 401 }),
    new Response(null, { status: 409 }),
    Response.json({ receipt, expiresAt: new Date(0).toISOString() }),
    Response.json({ receipt: "bad" }),
  ]) {
    const fetch = vi.fn(async () => result),
      submit = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(requestDownload(id, AbortSignal.timeout(3000), submit)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  }
  const fetch = vi.fn(async () =>
    Response.json({ receipt, expiresAt: new Date(Date.now() + 30000).toISOString() }),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(requestDownload(id, AbortSignal.abort(), vi.fn())).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("uses the installed owner's typed selection and save operations without exposing the form to the page", async () => {
  const data = { categories: ["files" as const], idempotencyKey: randomUUID() };
  const status = {
    id,
    categories: data.categories,
    status: "ready" as const,
    cutoff: new Date(Date.now() - 60000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    included: 1,
    excluded: [],
    bytes: 6,
    sha256: "a".repeat(64),
  };
  const viewer = { userId: randomUUID(), organizationId: randomUUID(), sessionId: randomUUID() };
  const request = vi.fn();
  const replies: unknown[] = [
    { latest: null },
    { items: [], nextCursor: null },
    status,
    { type: "application/zip", noStore: true },
    null,
    {
      id,
      categories: data.categories,
      cutoff: status.cutoff,
      included: 1,
      excluded: [],
      status: "cancelled",
      reason: "cancelled",
    },
  ];
  request.mockImplementation(async () => ({ status: 200, data: replies.shift() }));
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const config = vi.spyOn(runtime, "getRuntimeConfig").mockReturnValue({
    apiUrl: INSTALLED_WORKSPACE_ORIGIN,
    wsUrl: "",
    workspace: { viewer, request, socket: vi.fn(), subscribe: vi.fn() },
  });
  const signal = AbortSignal.timeout(5000);
  try {
    expect(await currentExport(signal)).toEqual({ latest: null });
    expect((await chooseSources("files", null, signal)).items).toEqual([]);
    expect((await prepareExport(data, signal)).id).toBe(id);
    await savePersonalCopy(status, signal);
    expect((await cancelExport(id, signal)).status).toBe("cancelled");
    expect(fetch).not.toHaveBeenCalled();
    const calls = request.mock.calls.map(([args]) => args);
    const base = "/api/v1/me/exports";
    expect(calls.map(({ path }) => path)).toEqual([
      base,
      base + "/choices?category=files",
      base,
      "/workspace/transfer",
      "/workspace/transfer",
      base + "/" + id + "/cancel",
    ]);
    expect(calls.every(({ viewer: v }) => v?.sessionId === viewer.sessionId)).toBe(true);
    expect(calls[3].body).toEqual({
      op: "open",
      id: expect.any(String),
      path: base + "/" + id,
      method: "GET",
    });
    expect(calls[4].body).toEqual({
      op: "save",
      id: calls[3].body.id,
      name: "personal-data.zip",
      expectedBytes: status.bytes,
    });
    request.mockClear();
    await expect(savePersonalCopy({ ...status, requiresOriginalSession: true }, signal)).rejects.toThrow();
    await expect(savePersonalCopy(status, AbortSignal.abort())).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  } finally {
    config.mockRestore();
  }
});
