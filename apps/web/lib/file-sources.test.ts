import {
  AttachmentLink,
  EventTypes,
  type FileRoot,
  type MemoryFile,
  type SandboxStatusView,
  type UploadItem,
  type ViewerKind,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { agentKeys } from "./agent-queries";
import type { FileViewerKind } from "./file-actions";
import { fileKeys } from "./file-query-keys";
import type { FileLocator, FileRootKey } from "./file-refs";
import { type FileSeed, type FileSourceState, memoryItemOf, useFileSource } from "./file-sources";
import { fetchLinkedBytes, linkFreshFor, onSavedFrame, SandboxTextContent } from "./files-queries";
import { memoryKeys } from "./memory-queries";
import { sandboxKeys } from "./sandbox-queries";
import { refKey, wordsOf } from "./text-file-adapter";

/**
 * Files' read side (07.25 D-07, D-09, D-26, D-28, D-47; UI-SPEC § 3.2, § 4.5, R9, R13): attachment and Saved bytes come
 * from the presigned URL of the link route, fetched without credentials so storage never sees the app's cookies; one
 * Saved key refreshes the list, the quota and the open file; the sandbox text carries its version.
 */

vi.mock("@/lib/api", async (importOriginal) => {
  type ApiModule = typeof import("@/lib/api");
  const actual = await importOriginal<ApiModule>();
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
  it("reauthorizes only the exact member download, without forwarding credentials to storage", async () => {
    const path = `/api/v1/attachments/${ATTACHMENT}/link`;
    const url = `http://localhost:4000/api/v1/attachments/${ATTACHMENT}/download?content=1`;
    const fetchMock = stubFetch(async () => new Response("image"));
    for (const candidate of [url, url.replace(ATTACHMENT, SAVED), `${url}&extra=1`, PRESIGNED]) {
      vi.mocked(api.get).mockResolvedValue({ url: candidate, expiresAt: "2026-12-11T10:05:00.000Z" });
      await fetchLinkedBytes(path);
      expect(fetchMock).toHaveBeenLastCalledWith(
        candidate,
        expect.objectContaining(
          candidate === url
            ? { credentials: "include", redirect: "error", cache: "no-store" }
            : { credentials: "omit" },
        ),
      );
    }
  });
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

// ---------------------------------------------------------------- useFileSource (Task 2)

const NOVA = "5d0c9b1e-2a3f-4b6c-8d7e-000000000010";
const SCOPE = "5d0c9b1e-2a3f-4b6c-8d7e-000000000020";
const MEMORY_FILE = "5d0c9b1e-2a3f-4b6c-8d7e-000000000021";
const CONVERSATION = "5d0c9b1e-2a3f-4b6c-8d7e-000000000030";
const MESSAGE = "5d0c9b1e-2a3f-4b6c-8d7e-000000000031";
const SAM = "5d0c9b1e-2a3f-4b6c-8d7e-000000000040";

function upload(over: Partial<UploadItem> = {}): UploadItem {
  return {
    attachmentId: ATTACHMENT,
    filename: "q3-report.pdf",
    contentType: "application/pdf",
    size: 120_000,
    createdAt: MODIFIED,
    conversationId: CONVERSATION,
    conversationTitle: "Supplier contract",
    messageId: MESSAGE,
    ...over,
  };
}

function sandboxStatus(files: boolean): SandboxStatusView {
  return {
    agentId: NOVA,
    state: "running",
    runtime: "gvisor",
    lastActiveAt: MODIFIED,
    diskBytes: 0,
    diskQuotaBytes: 1,
    cpuMsToday: 0,
    org: { cpuMinutesToday: 0, cpuMinutesPerDay: 10 },
    limits: { cpus: 1, memoryBytes: 1, pids: 1, idleStopMinutes: 1 },
    packages: 0,
    teamBot: false,
    stopReason: null,
    viewerCan: { files, control: files },
  };
}

function memoryFile(over: Partial<MemoryFile> = {}): MemoryFile {
  return {
    id: MEMORY_FILE,
    scopeId: SCOPE,
    path: "notes/a.md",
    version: 3,
    bytes: 12,
    updatedAt: MODIFIED,
    updatedBy: { kind: "user", id: SAM, displayName: "Sam", onBehalfOf: null },
    content: "# A\n",
    viewerCan: ["read", "write"],
    ...over,
  };
}

/** A query client as the app has it after Sam signed in: his personal agent Nova. */
function client(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  qc.setQueryData(agentKeys.personal, {
    bots: [
      {
        id: NOVA,
        name: "Nova",
        avatarUrl: null,
        color: "emerald",
        status: "ready",
        dmId: null,
        unreadChats: 0,
      },
    ],
    max: 3,
    canCreate: true,
  });
  return qc;
}

function failWith(qc: QueryClient, queryKey: readonly unknown[], error: Error) {
  qc.getQueryCache()
    .build(qc, { queryKey: [...queryKey] })
    .setState({ status: "error", error, fetchStatus: "idle", data: undefined });
}

/** Renders a component that calls `useFileSource` once and hands back what it returned. */
function sourceOf(locator: FileLocator | null, seed?: FileSeed, qc: QueryClient = client()): FileSourceState {
  let out: FileSourceState | undefined;
  function Harness() {
    out = useFileSource(locator, seed);
    return null;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  if (!out) throw new Error("the harness did not render");
  return out;
}

describe("memoryItemOf (07.26 D-17; UI-SPEC § 5.1, R11)", () => {
  const AGENT = { id: NOVA, name: "Nova", personal: true, enabled: true };
  const locator: FileLocator = { root: "memory", agentId: NOVA, ref: `${SCOPE}/notes/a.md` };
  const itemOf = (file: MemoryFile) =>
    memoryItemOf({ locator, path: file.path, memoryFile: file, scopeLabel: "Personal", agent: AGENT });

  it("memory items carry outsideContent from the server's answer only", () => {
    expect(itemOf(memoryFile({ outsideContent: true })).outsideContent).toBe(true);
    expect(itemOf(memoryFile({ outsideContent: false })).outsideContent).toBe(false);
    expect(itemOf(memoryFile()).outsideContent).toBe(false);
  });

  it("the other fields equal today's memory item", () => {
    expect(itemOf(memoryFile())).toEqual({
      locator,
      name: "a.md",
      size: 12,
      contentType: "text/markdown",
      viewerKind: "markdown",
      version: 3,
      location: ["Memory", "Personal", "notes"],
      editable: true,
      canChange: true,
      readOnly: false,
      rootFile: false,
      agent: AGENT,
      outsideContent: false,
    });
    expect(itemOf(memoryFile({ viewerCan: ["read"] }))).toMatchObject({
      editable: false,
      canChange: false,
      readOnly: true,
    });
    expect(
      memoryItemOf({
        locator,
        path: "MEMORY.md",
        memoryFile: memoryFile({ path: "MEMORY.md" }),
        agent: null,
      }),
    ).toMatchObject({ rootFile: true, location: ["Memory"], agent: null });
    expect(itemOf(memoryFile({ bytes: 262_145 })).editable).toBe(false);
  });

  it("useFileSource's memory item is memoryItemOf's", () => {
    const qc = client();
    const file = memoryFile({ outsideContent: true });
    qc.setQueryData(memoryKeys.file(SCOPE, file.path), file);
    qc.setQueryData(memoryKeys.scopes, {
      scopes: [
        {
          id: SCOPE,
          kind: "personal",
          label: "Personal",
          agentId: NOVA,
          unitId: null,
          unitKind: null,
          viewerCan: file.viewerCan,
        },
      ],
    });
    const state = sourceOf(locator, undefined, qc);
    expect(state.source?.item.outsideContent).toBe(true);
  });
});

describe("useFileSource", () => {
  it("an attachment reads bytes through /attachments/:id/link with credentials omit", async () => {
    const locator: FileLocator = { root: "attachment", agentId: NOVA, ref: ATTACHMENT };
    const { source, adapters, status } = sourceOf(locator, { attachment: upload() });
    expect(status).toBe("ready");
    expect(source?.item).toMatchObject({
      name: "q3-report.pdf",
      viewerKind: "pdf",
      editable: false,
      canChange: false,
      version: ATTACHMENT,
      location: ["Uploads", "In chats · from «Supplier contract»"],
      message: { conversationId: CONVERSATION, messageId: MESSAGE, title: "Supplier contract" },
      agent: { id: NOVA, name: "Nova", personal: true, enabled: true },
    });
    expect(adapters).toEqual({});

    vi.mocked(api.get).mockResolvedValue({ url: PRESIGNED, expiresAt: "2026-12-11T10:05:00.000Z" });
    const fetchMock = stubFetch(async () => new Response("%PDF-1.7"));
    const blob = await source?.readBytes();
    expect(await blob?.text()).toBe("%PDF-1.7");
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(`/api/v1/attachments/${ATTACHMENT}/link`);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(PRESIGNED);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit" });

    const text = sourceOf(locator, {
      attachment: upload({ filename: "notes.md", contentType: "text/markdown", size: 40 }),
    });
    expect(text.adapters.edit).toBeUndefined();
    expect(text.adapters.editCopy?.secrets).toBe("warn");
    expect(text.adapters.editCopy?.words?.save).toBe("Save copy");
    expect(text.source?.item.viewerKind).toBe("markdown");
    expect(text.source?.item.editable).toBe(false);

    stubFetch(async () => new Response("# Notes"));
    expect(await text.source?.readText()).toEqual({ text: "# Notes", version: ATTACHMENT });
  });

  it("the sandbox version comes from the content route", async () => {
    const path = "reports/q3.md";
    const content = { kind: "text", text: "# Q3", version: V, size: 4, modifiedAt: MODIFIED } as const;
    const seeded = (files: boolean) => {
      const qc = client();
      qc.setQueryData(fileKeys.sandboxText(NOVA, path), content);
      qc.setQueryData(sandboxKeys.status(NOVA), sandboxStatus(files));
      return qc;
    };
    const locator: FileLocator = { root: "sandbox", agentId: NOVA, ref: path };

    const { source, adapters, status } = sourceOf(locator, undefined, seeded(true));
    expect(status).toBe("ready");
    expect(source?.item).toMatchObject({
      name: "q3.md",
      viewerKind: "markdown",
      version: V,
      editable: true,
      canChange: true,
      readOnly: false,
      location: ["Sandbox", "reports"],
    });
    expect(adapters.edit?.key).toBe(refKey({ root: "sandbox", agentId: NOVA, ref: path }));
    expect(adapters.edit?.secrets).toBe("warn");
    expect(wordsOf(adapters.edit ?? {}).conflictStrip({ text: "", version: V })).toBe(
      "This file changed while you were editing. Nova or someone else saved it.",
    );

    vi.mocked(api.get).mockResolvedValue(content);
    expect(await source?.readText()).toEqual({ text: "# Q3", version: V });
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(
      `/api/v1/agents/${NOVA}/sandbox/files/content?path=reports%2Fq3.md`,
    );

    const reader = sourceOf(locator, undefined, seeded(false));
    expect(reader.source?.item.editable).toBe(false);
    expect(reader.adapters.edit).toBeUndefined();
  });

  it("FileRootKey equals the contracts FileRoot (type test)", () => {
    expectTypeOf<FileRootKey>().toEqualTypeOf<FileRoot>();
  });

  it("FileViewerKind equals ViewerKind (type test)", () => {
    expectTypeOf<FileViewerKind>().toEqualTypeOf<ViewerKind>();
  });

  it("memory editable follows the scope's write permission", () => {
    const run = (file: MemoryFile) => {
      const qc = client();
      qc.setQueryData(memoryKeys.file(SCOPE, file.path), file);
      qc.setQueryData(memoryKeys.scopes, {
        scopes: [
          {
            id: SCOPE,
            kind: "personal",
            label: "Personal",
            agentId: NOVA,
            unitId: null,
            unitKind: null,
            viewerCan: file.viewerCan,
          },
        ],
      });
      return sourceOf({ root: "memory", agentId: NOVA, ref: `${SCOPE}/${file.path}` }, undefined, qc);
    };

    const writer = run(memoryFile());
    expect(writer.status).toBe("ready");
    expect(writer.source?.item).toMatchObject({
      name: "a.md",
      version: 3,
      editable: true,
      canChange: true,
      readOnly: false,
      rootFile: false,
      location: ["Memory", "Personal", "notes"],
    });
    expect(writer.adapters.edit?.secrets).toBe("refuse");

    const reader = run(memoryFile({ viewerCan: ["read"] }));
    expect(reader.source?.item).toMatchObject({ readOnly: true, canChange: false, editable: false });
    expect(reader.adapters.edit).toBeUndefined();

    expect(run(memoryFile({ path: "MEMORY.md" })).source?.item.rootFile).toBe(true);

    const big = run(memoryFile({ bytes: 262_145 }));
    expect(big.source?.item.editable).toBe(false);
    expect(big.adapters.edit).toBeUndefined();
  });

  it("a Saved text file is edited in place by its owner", () => {
    const qc = client();
    qc.setQueryData(fileKeys.savedFile(SAVED), {
      id: SAVED,
      folder: "contracts/2026/",
      name: "offer.md",
      size: 30,
      contentType: "text/markdown",
      sha256: "c".repeat(64),
      version: 4,
      createdAt: MODIFIED,
      updatedAt: MODIFIED,
    });
    const { source, adapters } = sourceOf({ root: "saved", agentId: NOVA, ref: SAVED }, undefined, qc);
    expect(source?.item).toMatchObject({
      version: 4,
      editable: true,
      canChange: true,
      location: ["Uploads", "Saved", "contracts", "2026"],
    });
    expect(adapters.edit?.words?.conflictStrip?.({ text: "", version: 5 })).toBe(
      "You saved this file somewhere else while editing it here.",
    );
  });

  it("an invalid locator, a 404, a failure and a load each have their state", () => {
    expect(sourceOf({ root: "sandbox", agentId: NOVA, ref: "../x" })).toEqual({
      source: null,
      adapters: {},
      status: "unavailable",
    });
    expect(sourceOf({ root: "attachment", agentId: NOVA, ref: "not-an-id" }).status).toBe("unavailable");
    expect(sourceOf({ root: "saved", agentId: NOVA, ref: "contracts/" }).status).toBe("unavailable");
    expect(api.get).not.toHaveBeenCalled();

    const gone = client();
    failWith(gone, fileKeys.savedFile(SAVED), new ApiRequestError(404, "file_not_found", "gone"));
    expect(sourceOf({ root: "saved", agentId: NOVA, ref: SAVED }, undefined, gone).status).toBe(
      "unavailable",
    );

    const broken = client();
    failWith(broken, fileKeys.savedFile(SAVED), new ApiRequestError(500, "internal", "boom"));
    expect(sourceOf({ root: "saved", agentId: NOVA, ref: SAVED }, undefined, broken).status).toBe("error");

    const loading = sourceOf({ root: "saved", agentId: NOVA, ref: SAVED });
    expect(loading).toMatchObject({ source: null, status: "loading" });
  });
});
