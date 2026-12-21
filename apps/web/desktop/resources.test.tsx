import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SessionArtifactItem,
  type WorkspaceBridge,
  type WorkspaceReply,
  WorkspaceRequest,
  workspaceOperation,
} from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PDFJS_BASE, PDFJS_WORKER_SRC } from "@/lib/pdf-options";

const builder = new URL("../../desktop/vite.workspace.mjs", import.meta.url).href;
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
interface Asset {
  name: string;
  size: number;
  sha256: string;
}
async function stage() {
  const { stageWorkspaceResources, inventory } = await import(builder);
  const out = mkdtempSync(join(tmpdir(), "workspace-stage-"));
  roots.push(out);
  mkdirSync(join(out, "assets"));
  writeFileSync(
    join(out, "index.html"),
    '<script type="module" src="/assets/boot.js"></script><link rel="stylesheet" href="/assets/theme.css">',
  );
  writeFileSync(join(out, "assets/boot.js"), 'import("./details.js")');
  writeFileSync(join(out, "assets/details.js"), "export const loaded=true");
  writeFileSync(
    join(out, "assets/theme.css"),
    "@media(prefers-reduced-motion:reduce){.chat{animation:none}}",
  );
  await stageWorkspaceResources(out);
  return { out, seal: () => inventory(out) };
}

describe("packaged local resources", () => {
  it("refuses a static import cycle before the login entry can fail, while allowing lazy links back to it", async () => {
    const { assertWorkspaceGraph } = await import(builder);
    const chunks = [
      { type: "chunk", fileName: "login.js", imports: ["shell.js"], dynamicImports: ["files.js"] },
      { type: "chunk", fileName: "shell.js", imports: ["controls.js"], dynamicImports: [] },
      { type: "chunk", fileName: "controls.js", imports: [], dynamicImports: [] },
      { type: "chunk", fileName: "files.js", imports: ["login.js", "controls.js"], dynamicImports: [] },
      { type: "asset", fileName: "theme.css" },
    ];
    expect(() => assertWorkspaceGraph(chunks)).not.toThrow();
    expect(() =>
      assertWorkspaceGraph([
        ...chunks.slice(0, 2),
        { ...chunks[2], imports: ["files.js"] },
        ...chunks.slice(3),
      ]),
    ).toThrow(/cycle/);
    expect(() => assertWorkspaceGraph(chunks.slice(0, 3))).toThrow(/Missing/);
  });
  it("pins each lazy chunk, both emoji files, icon, worker, font, CMaps and decoders", async () => {
    const { out, seal } = await stage();
    seal();
    const files: Asset[] = JSON.parse(readFileSync(join(out, "assets.json"), "utf8")).files;
    const names = files.map((f) => `/${f.name}`);
    for (const path of [
      "/assets/details.js",
      "/assets/theme.css",
      "/assets/workspace-icon.png",
      "/emojibase/17.0.0/en/data.json",
      "/emojibase/17.0.0/en/messages.json",
      PDFJS_WORKER_SRC,
      `${PDFJS_BASE}standard_fonts/LiberationSans-Regular.ttf`,
      `${PDFJS_BASE}wasm/jbig2.wasm`,
      `${PDFJS_BASE}cmaps/Adobe-Japan1-0.bcmap`,
      `${PDFJS_BASE}iccs/CGATS001Compat-v2-micro.icc`,
    ])
      expect(names).toContain(path);
    expect(names.join(" ")).not.toMatch(/quickjs-eval|pdf\.sandbox|\.map\b|legacy\//);
    for (const file of files) {
      const data = readFileSync(join(out, file.name));
      expect(data.length).toBe(file.size);
      expect(createHash("sha256").update(data).digest("hex")).toBe(file.sha256);
    }
  });
  it.each(["missing", "remote", "worker", "link", "style"])(
    "rejects %s assets before signing a manifest",
    async (problem) => {
      const { out, seal } = await stage();
      if (problem === "missing") rmSync(join(out, "assets/details.js"));
      if (problem === "remote")
        writeFileSync(join(out, "assets/boot.js"), 'import("https://other.invalid/a.js")');
      if (problem === "worker") rmSync(join(out, PDFJS_WORKER_SRC));
      if (problem === "link")
        writeFileSync(join(out, "index.html"), '<script src="//other.invalid/boot.js"></script>');
      if (problem === "style")
        writeFileSync(join(out, "assets/theme.css"), "a{background:url(https://other.invalid/img.png)}");
      expect(seal).toThrow();
      expect(existsSync(join(out, "assets.json"))).toBe(false);
    },
  );
});

describe("member resource decisions", () => {
  const viewer = { organizationId: randomUUID(), sessionId: randomUUID(), userId: randomUUID() };
  const id = randomUUID();
  it.each([
    "/hr/access",
    "/hr/months/2026-10",
    `/hr/people/${id}`,
    `/files/shared/${id}?generation=1&version=2`,
    `/attachments/${id}/link`,
    "/tool-approval-policies/access",
    "/mini-apps/drafts",
    "/memory/scopes",
    "/skills?tab=mine",
    "/connectors",
    "/keychain",
  ])("allows an exact GET %s only with a current viewer", (path) => {
    const request = { method: "GET", path: `/api/v1${path}`, viewer };
    expect(WorkspaceRequest.safeParse(request).success, path).toBe(true);
    expect(WorkspaceRequest.safeParse({ ...request, viewer: undefined }).success).toBe(false);
    expect(
      WorkspaceRequest.safeParse({
        ...request,
        path: `${request.path + (path.includes("?") ? "&" : "?")}unsafe=1`,
      }).success,
    ).toBe(false);
  });
  it("refuses unknown controls, malformed dynamic values and auth endpoints", () => {
    for (const path of [
      `/files/shared/${id}?version=1`,
      `/files/shared/${id}?generation=0&version=1`,
      `/attachments/${id}/link?host=x`,
      "/auth/token",
      "/hr/months/..",
      "/devices/pairings/lookup",
    ])
      expect(workspaceOperation("GET", `/api/v1${path}`), path).toBeNull();
    // ADR-0115: any other member shape is at most the generic member request, which the API itself decides.
    for (const path of [
      "/hr/months/2026-13",
      "/hr/people/other",
      "/hr/admin",
      "/settings/all",
      "/me/sessions",
    ]) {
      const op = workspaceOperation("GET", `/api/v1${path}`);
      expect(op, path).toMatchObject({ scope: "member", generic: true });
      expect(op?.primary ?? op?.transfer ?? op?.query, path).toBeUndefined();
    }
  });
});

const owner = vi.hoisted(() => ({ config: { apiUrl: "ocw-app://workspace" } as Record<string, unknown> }));
vi.mock("@/lib/config", () => ({ getRuntimeConfig: () => owner.config }));
function artifact(): SessionArtifactItem {
  return {
    artifactId: randomUUID(),
    version: 1,
    filename: "report.txt",
    contentType: "text/plain",
    sizeBytes: 6,
    canDownload: true,
    canShare: true,
    publishedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
}

describe("browser and installed transfer clients", () => {
  afterEach(() => {
    owner.config = { apiUrl: "ocw-app://workspace" };
    vi.unstubAllGlobals();
  });
  function install() {
    const send = vi.fn();
    const net = vi.fn();
    const viewer = { sessionId: randomUUID(), userId: randomUUID(), organizationId: randomUUID() };
    owner.config = { apiUrl: "ocw-app://workspace", workspace: { request: send, viewer } };
    vi.stubGlobal("fetch", net);
    return { send, net, viewer };
  }

  it("keeps authenticated versioned result previews and saves on the private transfer channel", async () => {
    const { readInstalledArtifact } = await import("./artifact-transfer");
    const { send, net, viewer } = install();
    const bridge = owner.config.workspace as WorkspaceBridge;
    const sessionId = randomUUID();
    const item = artifact();
    const source = { messageId: randomUUID(), generation: randomUUID() };
    const read = (action: "preview" | "download") =>
      readInstalledArtifact(
        bridge,
        sessionId,
        item,
        { action, version: item.version, origin: source },
        new AbortController().signal,
      );
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "text/plain", noStore: true } })
      .mockResolvedValueOnce({ status: 200, data: { done: false, bytes: "UmVzdWx0" } })
      .mockResolvedValueOnce({ status: 200, data: { done: true } });
    expect(await read("preview")).toBe("Result");
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "application/octet-stream", noStore: true } })
      .mockResolvedValueOnce({ status: 200, data: null });
    expect(await read("download")).toBeUndefined();
    const steps = send.mock.calls.map(([request]) => request);
    expect(
      steps.every((entry) => entry.path === "/workspace/transfer" && entry.viewer.userId === viewer.userId),
    ).toBe(true);
    expect(steps.map((entry) => entry.body.op)).toEqual(["open", "read", "read", "open", "save"]);
    for (const [step, action] of [
      [steps[0], "preview"],
      [steps[3], "download"],
    ] as const) {
      expect(step.body).toEqual({
        op: "open",
        id: expect.any(String),
        path: `/api/v1/work-sessions/${sessionId}/artifacts/${item.artifactId}/links`,
        method: "POST",
        body: { action, version: 1, origin: source },
      });
    }
    expect(steps[0].body.id).not.toBe(steps[3].body.id);
    expect(steps[4].body).toEqual({ op: "save", id: steps[3].body.id, name: "report.txt", expectedBytes: 6 });
    expect(net).not.toHaveBeenCalled();
  });

  it("recognizes only a dismissed native artifact dialog as a neutral outcome", async () => {
    const { readInstalledArtifact } = await import("./artifact-transfer");
    const { send, net } = install();
    const bridge = owner.config.workspace as WorkspaceBridge;
    const sessionId = randomUUID();
    const item = artifact();
    const save = (status: number) => {
      send
        .mockResolvedValueOnce({ status: 200, data: { type: "application/octet-stream", noStore: true } })
        .mockResolvedValueOnce({ status, data: null });
      return readInstalledArtifact(
        bridge,
        sessionId,
        item,
        { action: "download", version: 1 },
        new AbortController().signal,
      );
    };
    expect(await save(205)).toBeNull();
    expect(await save(200)).toBeUndefined();
    await expect(save(409)).rejects.toThrow();
    await expect(save(403)).rejects.toThrow();
    expect(net).not.toHaveBeenCalled();
  });

  it("refuses stale versions, borrowed workspaces, denied download, raw names and oversized preview data", async () => {
    const { readInstalledArtifact } = await import("./artifact-transfer");
    const { send, net } = install();
    const bridge = owner.config.workspace as WorkspaceBridge;
    const sessionId = randomUUID();
    const item = artifact();
    const signal = new AbortController().signal;
    const download = { action: "download", version: 1 } as const;
    await expect(readInstalledArtifact({ ...bridge }, sessionId, item, download, signal)).rejects.toThrow();
    await expect(
      readInstalledArtifact(bridge, sessionId, item, { ...download, version: 2 }, signal),
    ).rejects.toThrow();
    await expect(
      readInstalledArtifact(bridge, sessionId, { ...item, canDownload: false }, download, signal),
    ).rejects.toThrow();
    await expect(
      readInstalledArtifact(bridge, sessionId, { ...item, filename: "../report.txt" }, download, signal),
    ).rejects.toThrow();
    await expect(
      readInstalledArtifact(bridge, sessionId, item, download, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "text/plain", noStore: true } })
      .mockResolvedValueOnce({
        status: 200,
        data: { done: false, bytes: Buffer.alloc(4097, 1).toString("base64") },
      })
      .mockResolvedValueOnce({ status: 200, data: null });
    await expect(
      readInstalledArtifact(bridge, sessionId, item, { action: "preview", version: 1 }, signal),
    ).rejects.toThrow();
    expect(send.mock.calls.at(-1)?.[0]?.body.op).toBe("cancel");
    expect(net).not.toHaveBeenCalled();
  });

  it("cancels a pending installed save on lifetime loss without an extra request", async () => {
    const { readInstalledArtifact } = await import("./artifact-transfer");
    const { send } = install();
    const signal = new AbortController();
    const bridge = owner.config.workspace as WorkspaceBridge;
    const pending = Promise.withResolvers<WorkspaceReply>();
    const started = Promise.withResolvers<void>();
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "application/octet-stream", noStore: true } })
      .mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      })
      .mockResolvedValueOnce({ status: 200, data: null });
    const save = readInstalledArtifact(
      bridge,
      randomUUID(),
      artifact(),
      { action: "download", version: 1 },
      signal.signal,
    );
    await started.promise;
    signal.abort();
    pending.resolve({ status: 200, data: null });
    await expect(save).rejects.toMatchObject({ name: "AbortError" });
    expect(send.mock.calls.map(([req]) => req.body.op)).toEqual(["open", "save", "cancel"]);
  });
  it("preserves ordinary browser fetch and explicitly refuses unknown renderer destinations", async () => {
    const { workspaceFetch } = await import("@/lib/workspace-transfer");
    const response = new Response("web");
    const web = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", web);
    const init = { credentials: "omit" as const };
    expect(await workspaceFetch("https://store.example/file", init)).toBe(response);
    expect(web).toHaveBeenCalledWith("https://store.example/file", init);
    const { net, send } = install();
    for (const path of [
      "https://unknown.invalid/",
      "//unknown.invalid/",
      "ocw-app://workspace/api/auth/token",
      "ocw-app://workspace/api/v1/me",
    ]) {
      await expect(workspaceFetch(path)).rejects.toThrow();
    }
    expect(net).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("reads an export in order without headers or raw responses crossing the bridge", async () => {
    const { workspaceFetch } = await import("@/lib/workspace-transfer");
    const { send, viewer, net } = install();
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "text/markdown", noStore: true } })
      .mockResolvedValueOnce({ status: 200, data: { bytes: "YQ==", done: false } })
      .mockResolvedValueOnce({ status: 200, data: { bytes: "Yg==", done: false } })
      .mockResolvedValueOnce({ status: 200, data: { done: true } });
    const path = `/api/v1/conversations/${randomUUID()}/export`;
    const request = { destination: "download", format: "markdown" };
    const response = await workspaceFetch(`ocw-app://workspace${path}`, {
      method: "POST",
      body: JSON.stringify(request),
      headers: { "content-type": "application/json" },
    });
    expect(await response.text()).toBe("ab");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const id = send.mock.calls[0]![0].body.id;
    expect(send.mock.calls[0]![0]).toEqual({
      method: "POST",
      path: "/workspace/transfer",
      viewer,
      body: { op: "open", id, path, method: "POST", body: request },
    });
    expect(send.mock.calls.slice(1).map(([item]) => item.body)).toEqual(
      Array.from({ length: 3 }, () => ({ op: "read", id })),
    );
    expect(net).not.toHaveBeenCalled();
  });
  it("saves one authorized export in main without reading it back, and handles a cancelled dialog", async () => {
    const { exportConversation } = await import("@/lib/chat-exports");
    const { send, net } = install();
    const exportFile = () =>
      exportConversation(
        randomUUID(),
        { format: "markdown", destination: "download" },
        new AbortController().signal,
      );
    const opened = { status: 200, data: { type: "text/markdown", noStore: true } };
    send.mockResolvedValueOnce(opened).mockResolvedValueOnce({ status: 200, data: null });
    expect(await exportFile()).toEqual({ destination: "installed" });
    const id = send.mock.calls[0]![0].body.id;
    expect(send.mock.calls.map(([entry]) => entry.body.op)).toEqual(["open", "save"]);
    expect(send.mock.calls[1]![0].body).toEqual({ op: "save", id, name: "conversation.md" });
    send.mockResolvedValueOnce(opened).mockResolvedValueOnce({ status: 409, data: null });
    await expect(exportFile()).rejects.toMatchObject({ name: "AbortError" });
    expect(net).not.toHaveBeenCalled();
  });
  it("uses the existing browser file reader on web and freshly checks the reviewed memory version when installed", async () => {
    const { saveViewerFile } = await import("@/lib/file-mutations");
    const memoryId = randomUUID();
    const sample = new Blob(["sample"]);
    const source = {
      item: {
        locator: { root: "memory", ref: `${memoryId}/sample.md`, agentId: null },
        name: "sample.md",
        size: 6,
        version: 2,
        contentType: "text/markdown",
        viewerKind: "markdown",
        editable: false,
        canChange: false,
        readOnly: true,
        agent: null,
        location: [],
      },
      readBytes: vi.fn(async () => sample),
      readText: vi.fn(),
    } as const;
    const browser = vi.fn();
    await saveViewerFile({ ...source, item: { ...source.item, location: [] } }, browser);
    expect(browser).toHaveBeenCalledExactlyOnceWith(sample, "sample.md");
    const { send, net } = install();
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "text/plain", noStore: true } })
      .mockResolvedValueOnce({ status: 200, data: null });
    await saveViewerFile({ ...source, item: { ...source.item, location: [] } }, browser);
    expect(send.mock.calls[0]![0].body).toMatchObject({
      op: "open",
      method: "GET",
      path: `/api/v1/memory/scopes/${memoryId}/file?path=sample.md`,
      textVersion: 2,
    });
    expect(send.mock.calls[1]![0].body).toMatchObject({ op: "save", name: "sample.md" });
    expect(source.readBytes).toHaveBeenCalledTimes(1);
    expect(net).not.toHaveBeenCalled();
    expect(browser).toHaveBeenCalledTimes(1);
  });
  it("preserves the exact shared file version, availability and cancellation on installed saves", async () => {
    const { saveViewerFile } = await import("@/lib/file-mutations");
    const { buildSharedSource } = await import("@/components/files/shared-source");
    const { send, net } = install();
    const file = {
      ref: { root: "shared", itemId: randomUUID(), generation: 3, version: 2 },
      name: "shared.md",
      bytes: 7,
      viewer: "markdown",
      updatedAt: new Date().toISOString(),
      role: "viewer",
      type: "text/markdown",
      canEdit: false,
      canDownload: true,
    } as const;
    const signal = new AbortController();
    const ctx = { scope: "member", signal: signal.signal, lost: vi.fn(), conflict: vi.fn(), saved: vi.fn() };
    const browser = vi.fn();
    const open = (canDownload = true) => buildSharedSource({ ...file, canDownload }, ctx).source;
    await expect(saveViewerFile(open(false), browser)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    const withdrawn = open();
    send.mockResolvedValueOnce({ status: 403, data: null });
    await expect(saveViewerFile(withdrawn, browser)).rejects.toMatchObject({ status: 403 });
    expect(ctx.lost).toHaveBeenCalledTimes(1);
    await expect(saveViewerFile(withdrawn, browser)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
    const selected = open();
    const dialog = Promise.withResolvers<{ status: number; data: null }>();
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "text/markdown", noStore: true } })
      .mockReturnValueOnce(dialog.promise)
      .mockResolvedValue({ status: 200, data: null });
    const pending = saveViewerFile(selected, browser);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[0]![0].body.path).toBe(
      `/api/v1/files/shared/${file.ref.itemId}/download?generation=3&version=2`,
    );
    expect(send.mock.calls[1]![0].body).toMatchObject({ op: "save", name: "shared.md", expectedBytes: 7 });
    signal.abort();
    dialog.resolve({ status: 403, data: null });
    await expect(pending).rejects.toThrow();
    expect(send.mock.calls[2]![0].body.op).toBe("cancel");
    await expect(saveViewerFile(selected, browser)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(3);
    expect(browser).not.toHaveBeenCalled();
    expect(net).not.toHaveBeenCalled();
  });
  it("loads a private image through its one-time grant and releases the local URL", async () => {
    const { installedObjectUrl } = await import("@/lib/workspace-transfer");
    const { send, net } = install();
    send
      .mockResolvedValueOnce({ status: 200, data: { type: "image/png", noStore: false } })
      .mockResolvedValueOnce({ status: 200, data: { bytes: "YQ==", done: false } })
      .mockResolvedValueOnce({ status: 200, data: { done: true } });
    const image = await installedObjectUrl(
      `ocw-transfer://object/${randomUUID()}`,
      new AbortController().signal,
    );
    expect(image.url.startsWith("blob:")).toBe(true);
    expect(send.mock.calls.map(([entry]) => entry.body.op)).toEqual(["open", "read", "read"]);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    try {
      image.release();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(image.url);
    } finally {
      revoke.mockRestore();
    }
    expect(net).not.toHaveBeenCalled();
  });
  it("chunks an upload and cancels an active read on abort", async () => {
    const { workspaceFetch } = await import("@/lib/workspace-transfer");
    const { send, net } = install();
    const url = `ocw-transfer://object/${randomUUID()}`;
    send.mockResolvedValue({ status: 200, data: null });
    const progress = vi.fn();
    const upload = await workspaceFetch(
      url,
      { method: "PUT", body: new Blob([new Uint8Array(49153)]) },
      progress,
    );
    expect(upload.ok).toBe(true);
    expect(send.mock.calls.map(([i]) => i.body.op)).toEqual(["open", "write", "write", "finish"]);
    expect(send.mock.calls.map(([i]) => i.body.bytes?.length ?? 0)).toEqual([0, 65536, 4, 0]);
    expect(progress).toHaveBeenLastCalledWith(1);
    send.mockClear();
    send.mockResolvedValueOnce({ status: 200, data: { type: "application/octet-stream", noStore: false } });
    const abort = new AbortController();
    const read = await workspaceFetch(url, { signal: abort.signal });
    abort.abort();
    await expect(read.text()).rejects.toThrow();
    expect(send.mock.calls.some(([i]) => i.body.op === "cancel")).toBe(true);
    expect(net).not.toHaveBeenCalled();
  });
});
