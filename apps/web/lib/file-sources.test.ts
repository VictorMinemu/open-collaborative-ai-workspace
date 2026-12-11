import { AttachmentLink, EventTypes } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { fileKeys } from "./file-query-keys";
import { fetchLinkedBytes, linkFreshFor, onSavedFrame, SandboxTextContent } from "./files-queries";

/**
 * Files' read side (07.25 D-07, D-09, D-26, D-28, D-47; UI-SPEC § 3.2, § 4.5, R9, R13): attachment and Saved bytes come
 * from the presigned URL of the link route, fetched without credentials so storage never sees the app's cookies; one
 * Saved key refreshes the list, the quota and the open file; the sandbox text carries its version.
 */

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

const ATTACHMENT = "5d0c9b1e-2a3f-4b6c-8d7e-000000000001";
const SAVED = "5d0c9b1e-2a3f-4b6c-8d7e-000000000002";
const PRESIGNED = "https://objects.example.test/bucket/att?X-Amz-Signature=abc";
const V = "a".repeat(64);
const MODIFIED = "2026-12-01T10:00:00.000Z";

afterEach(() => {
  vi.mocked(api.get).mockReset();
  vi.unstubAllGlobals();
});

function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const frame = (type: string, op: "ev" | "eph" = "ev"): TopicFrame =>
  (op === "ev"
    ? { op, topic: "user:x", seq: 1, type, data: { savedFileId: SAVED } }
    : { op, topic: "user:x", type, data: {} }) as TopicFrame;

describe("fetchLinkedBytes", () => {
  it("linked bytes are fetched with credentials omit", async () => {
    vi.mocked(api.get).mockResolvedValue({ url: PRESIGNED, expiresAt: "2026-12-11T10:05:00.000Z" });
    const fetchMock = stubFetch(async () => new Response("hello", { status: 200 }));

    const blob = await fetchLinkedBytes(`/api/v1/attachments/${ATTACHMENT}/link`);

    expect(api.get).toHaveBeenCalledWith(
      `/api/v1/attachments/${ATTACHMENT}/link`,
      expect.objectContaining({ schema: AttachmentLink }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(PRESIGNED);
    expect(init).toMatchObject({ credentials: "omit" });
    expect(await blob.text()).toBe("hello");
  });

  it("a non-OK answer from storage rejects with its status; a failed fetch is a network error", async () => {
    vi.mocked(api.get).mockResolvedValue({ url: PRESIGNED, expiresAt: "2026-12-11T10:05:00.000Z" });
    stubFetch(async () => new Response("denied", { status: 403, statusText: "Forbidden" }));
    const refused = await fetchLinkedBytes(`/api/v1/me/saved-files/${SAVED}/link`).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiRequestError);
    expect((refused as ApiRequestError).status).toBe(403);

    stubFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    const offline = await fetchLinkedBytes(`/api/v1/me/saved-files/${SAVED}/link`).catch((e: unknown) => e);
    expect(offline).toBeInstanceOf(ApiRequestError);
    expect((offline as ApiRequestError).isNetwork).toBe(true);
  });
});

describe("Saved events", () => {
  it("one Saved key refreshes list, quota and file", () => {
    expect(fileKeys.savedQuota.slice(0, fileKeys.saved.length)).toEqual([...fileKeys.saved]);
    expect(fileKeys.savedFile(SAVED).slice(0, fileKeys.saved.length)).toEqual([...fileKeys.saved]);

    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    for (const type of [
      EventTypes.savedFileCreated,
      EventTypes.savedFileUpdated,
      EventTypes.savedFileDeleted,
    ]) {
      onSavedFrame(qc, frame(type));
    }
    expect(invalidate).toHaveBeenCalledTimes(3);
    for (const call of invalidate.mock.calls) expect(call[0]).toEqual({ queryKey: fileKeys.saved });

    invalidate.mockClear();
    onSavedFrame(qc, frame(EventTypes.messageCreated));
    onSavedFrame(qc, frame(EventTypes.savedFileCreated, "eph"));
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe("SandboxTextContent", () => {
  it("the sandbox text schema accepts a 1 MiB text with its version", () => {
    const text = "x".repeat(900 * 1024);
    const parsed = SandboxTextContent.parse({
      kind: "text",
      text,
      version: V,
      size: text.length,
      modifiedAt: MODIFIED,
    });
    expect(parsed).toMatchObject({ kind: "text", version: V });

    expect(() =>
      SandboxTextContent.parse({ kind: "text", text: "hi", size: 2, modifiedAt: MODIFIED }),
    ).toThrow();
    expect(() =>
      SandboxTextContent.parse({ kind: "text", text: "hi", version: "abc", size: 2, modifiedAt: MODIFIED }),
    ).toThrow();
    expect(() =>
      SandboxTextContent.parse({
        kind: "text",
        text: "x".repeat(1_048_577),
        version: V,
        size: 1_048_577,
        modifiedAt: MODIFIED,
      }),
    ).toThrow();

    expect(
      SandboxTextContent.parse({ kind: "image", mimeType: "image/png", size: 10, modifiedAt: MODIFIED }),
    ).toMatchObject({ kind: "image" });
    expect(SandboxTextContent.parse({ kind: "binary", size: 10, modifiedAt: MODIFIED })).toMatchObject({
      kind: "binary",
    });
    expect(
      SandboxTextContent.parse({ kind: "too_large", size: 5_000_000, modifiedAt: MODIFIED }),
    ).toMatchObject({
      kind: "too_large",
    });
    expect(() => SandboxTextContent.parse({ kind: "folder", size: 1, modifiedAt: MODIFIED })).toThrow();
  });
});

describe("linkFreshFor", () => {
  it("is the time left minus 30 s and never below 0", () => {
    const now = Date.parse("2026-12-11T10:00:00.000Z");
    expect(linkFreshFor("2026-12-11T10:05:00.000Z", now)).toBe(270_000);
    expect(linkFreshFor("2026-12-11T10:00:20.000Z", now)).toBe(0);
    expect(linkFreshFor("2026-12-11T09:59:00.000Z", now)).toBe(0);
    expect(linkFreshFor("not a date", now)).toBe(0);
  });
});
