import { type Attachment, MemoryFile, type SavedFile } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import {
  createFileActionRunner,
  type FileActionRunnerDeps,
  type FileOps,
  goToMessagePath,
  markMemoryFileReviewed,
} from "./file-action-runner";
import type { FileHostContext, FileItem } from "./file-actions";
import { filesPath } from "./file-refs";
import { closeFileViewer, requestFileViewer, useFileViewerRequestStore } from "./file-viewer-request";
import { memoryKeys } from "./memory-queries";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, api: { ...actual.api, post: vi.fn() } };
});

/**
 * 07.25-22 Task 2 (D-22, D-24, D-32, D-41, D-44; UI-SPEC § 10.2, § 11.4-11.9, § 12): the runner performs every menu
 * item against the right root and ends in the specified toast or navigation. Pure (`createFileActionRunner` with fakes:
 * no React, no network). The server decides every act; the runner only maps refusals to plain sentences.
 */

const NOVA = "01a11635-d6e7-7c87-9f17-0000000000b1";
const ATT = "01a11635-d6e7-7c87-9f17-0000000000f1";
const SAVED_ID = "01a11635-d6e7-7c87-9f17-0000000000f2";
const COPY_ID = "01a11635-d6e7-7c87-9f17-0000000000f3";
const SCOPE = "01a11635-d6e7-7c87-9f17-0000000000a1";
const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const CHANNEL = "01a11635-d6e7-7c87-9f17-0000000000c2";
const MSG = "01a11635-d6e7-7c87-9f17-0000000000d1";
const FILE_ID = "01a11635-d6e7-7c87-9f17-0000000000e1";

const agent = { id: NOVA, name: "Nova", personal: true, enabled: true };

const base = {
  size: 1200,
  contentType: "text/markdown",
  viewerKind: "markdown" as const,
  version: null,
  location: [],
  editable: false,
  canChange: true,
  readOnly: false,
  agent,
};

const attachment = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "attachment", agentId: NOVA, ref: ATT },
  name: "notes.md",
  canChange: false,
  readOnly: true,
  message: { conversationId: CHAT, messageId: MSG, title: "Nova" },
  ...over,
});

const saved = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "saved", agentId: NOVA, ref: SAVED_ID },
  name: "q3.md",
  location: ["Saved"],
  ...over,
});

const sandbox = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "sandbox", agentId: NOVA, ref: "reports/q3.md" },
  name: "q3.md",
  ...over,
});

const memory = (over: Partial<FileItem> = {}): FileItem => ({
  ...base,
  locator: { root: "memory", agentId: NOVA, ref: `${SCOPE}/notes/a.md` },
  name: "a.md",
  version: 3,
  ...over,
});

const ctx = (over: Partial<FileHostContext> = {}): FileHostContext => ({
  host: "files",
  inViewer: false,
  dockShowsIt: false,
  windows: true,
  messageId: null,
  memoryOn: true,
  savedFull: false,
  hasPersonalAgent: true,
  openedFrom: null,
  ...over,
});

const savedFile = (over: Partial<SavedFile> = {}): SavedFile => ({
  id: SAVED_ID,
  folder: "",
  name: "notes.md",
  size: 1200,
  contentType: "text/markdown",
  sha256: "a".repeat(64),
  version: 1,
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
  ...over,
});

const copied: Attachment = {
  id: COPY_ID,
  conversationId: CHAT,
  messageId: null,
  filename: "notes.md",
  contentType: "text/markdown",
  size: 1200,
  status: "ready",
  isImage: false,
  width: null,
  height: null,
  previewUrl: null,
  largeUrl: null,
  downloadUrl: `/api/v1/attachments/${COPY_ID}/download`,
  createdAt: "2026-12-10T10:00:00.000Z",
};

interface ToastCall {
  kind: "success" | "error";
  message: string;
  action?: { label: string; onClick: () => void };
}

function fakes(item: FileItem, hostCtx: FileHostContext = ctx(), over: Partial<FileActionRunnerDeps> = {}) {
  const toasts: ToastCall[] = [];
  const pushes: string[] = [];
  const ops: { [K in keyof FileOps]: ReturnType<typeof vi.fn> } = {
    saveToFiles: vi.fn(async () => savedFile()),
    sendToChat: vi.fn(async () => ({ attachment: copied })),
    renameSaved: vi.fn(async () => savedFile({ name: "q4.md" })),
    moveSaved: vi.fn(async () => savedFile()),
    deleteSaved: vi.fn(async () => {}),
    moveSandbox: vi.fn(async () => {}),
    deleteSandbox: vi.fn(async () => {}),
    memoryFile: vi.fn(async () => ({ id: FILE_ID, version: 4 })),
    renameMemory: vi.fn(async () => {}),
    deleteMemory: vi.fn(async () => {}),
    markMemoryReviewed: vi.fn(async () => {}),
    ensurePersonalScope: vi.fn(async () => ({ id: SCOPE })),
    createMemoryFile: vi.fn(async () => {}),
    readText: vi.fn(async () => "# Notes"),
    download: vi.fn(async () => {}),
    copyText: vi.fn(async () => {}),
  };
  const deps: FileActionRunnerDeps = {
    item,
    ctx: hostCtx,
    navigate: (href) => pushes.push(href),
    toast: {
      success: (message, opts) => toasts.push({ kind: "success", message, action: opts?.action }),
      error: (message) => toasts.push({ kind: "error", message }),
    },
    pinToDock: vi.fn(),
    openWindow: vi.fn(),
    requestViewer: vi.fn(),
    focusAsk: vi.fn(),
    handOff: vi.fn(),
    openDialog: vi.fn(),
    channelIds: async () => [CHANNEL],
    personalAgentId: async () => NOVA,
    siblingNames: () => ["q3.md", "q4.md", "b.md"],
    folder: "",
    rootLabel: "Saved",
    ops: ops as unknown as FileOps,
    ...over,
  };
  return { deps, ops, toasts, pushes, runner: createFileActionRunner(deps) };
}

/** Lets the runner's promise chains settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("Save to Files (UI-SPEC § 10.2)", () => {
  it("Save to Files toasts with Open → /agent/<agent>/files/saved/<id>", async () => {
    const f = fakes(attachment());
    f.runner.run("save");
    await settle();
    expect(f.ops.saveToFiles).toHaveBeenCalledWith({ attachmentId: ATT });
    expect(f.toasts).toHaveLength(1);
    const t = f.toasts[0];
    expect(t?.kind).toBe("success");
    expect(t?.message).toBe("Saved to Files");
    expect(t?.action?.label).toBe("Open");
    t?.action?.onClick();
    expect(f.pushes).toEqual([`/agent/${NOVA}/files/saved/${SAVED_ID}`]);

    // A name that was taken gets the duplicate's name in the toast.
    const g = fakes(attachment());
    g.ops.saveToFiles.mockResolvedValueOnce(savedFile({ name: "notes (2).md" }));
    g.runner.run("save");
    await settle();
    expect(g.toasts[0]?.message).toBe("Saved to Files as “notes (2).md”");

    // A second press while the first is pending does nothing.
    const h = fakes(attachment());
    let release: (v: SavedFile) => void = () => {};
    h.ops.saveToFiles.mockImplementationOnce(() => new Promise<SavedFile>((r) => (release = r)));
    h.runner.run("save");
    h.runner.run("save");
    expect(h.ops.saveToFiles).toHaveBeenCalledTimes(1);
    release(savedFile());
    await settle();
    h.runner.run("save");
    expect(h.ops.saveToFiles).toHaveBeenCalledTimes(2);
  });

  it("a quota refusal toasts the plain sentence", async () => {
    const cases: Array<[unknown, string]> = [
      [
        new ApiRequestError(409, "saved_files_full_bytes", "full", { maxBytes: 1073741824 }),
        "Your saved files are full (1 GB). Delete some to save this one.",
      ],
      [
        new ApiRequestError(409, "saved_files_full_count", "full", { maxCount: 2000 }),
        "You have 2,000 saved files, the most you can keep. Delete some to save this one.",
      ],
      [new ApiRequestError(404, "not_found", "gone"), "This file isn't available anymore."],
      [
        new ApiRequestError(0, "network_error", "Can't reach the server"),
        "You're offline. Try again when you're back online.",
      ],
      [new ApiRequestError(500, "internal", "boom"), "Couldn't save to Files. Try again."],
      [new Error("weird"), "Couldn't save to Files. Try again."],
    ];
    for (const [err, sentence] of cases) {
      const f = fakes(attachment());
      f.ops.saveToFiles.mockRejectedValueOnce(err);
      f.runner.run("save");
      await settle();
      expect(f.toasts).toEqual([{ kind: "error", message: sentence }]);
      expect(f.pushes).toEqual([]);
    }
  });
});

describe("Send to a chat (UI-SPEC § 11.8)", () => {
  it("Send to a chat hands the copy to that conversation's composer and goes there", async () => {
    // The handoff happens before the navigation, so the composer finds it when it mounts.
    const log: string[] = [];
    const f = fakes(attachment(), ctx(), {
      handOff: vi.fn((conversationId: string, a: Attachment) =>
        log.push(`handoff ${conversationId} ${a.id}`),
      ),
      navigate: (href: string) => log.push(`go ${href}`),
    });
    await f.runner.sendTo({ conversationId: CHAT, kind: "agent_chat", title: "Q3 plan", lastActivityAt: "" });
    expect(f.ops.sendToChat).toHaveBeenCalledWith({
      ref: { root: "attachment", attachmentId: ATT },
      conversationId: CHAT,
    });
    expect(log).toEqual([`handoff ${CHAT} ${COPY_ID}`, `go /agent/c/${CHAT}`]);

    const ch = fakes(saved());
    await ch.runner.sendTo({
      conversationId: CHANNEL,
      kind: "channel",
      title: "general",
      lastActivityAt: "",
    });
    expect(ch.ops.sendToChat).toHaveBeenCalledWith({
      ref: { root: "saved", savedFileId: SAVED_ID },
      conversationId: CHANNEL,
    });
    expect(ch.pushes).toEqual([`/chat/${CHANNEL}`]);

    const dm = fakes(attachment());
    await dm.runner.sendTo({ conversationId: CHAT, kind: "dm", title: "Ana", lastActivityAt: "" });
    expect(dm.pushes).toEqual([`/chat/dm/${CHAT}`]);
    const group = fakes(attachment());
    await group.runner.sendTo({ conversationId: CHAT, kind: "group", title: "Ana, Bo", lastActivityAt: "" });
    expect(group.pushes).toEqual([`/chat/dm/${CHAT}`]);

    // A refusal goes back to the dialog (shown inline there), with no handoff and no navigation.
    const no = fakes(attachment());
    const refusal = new ApiRequestError(403, "forbidden", "no");
    no.ops.sendToChat.mockRejectedValueOnce(refusal);
    await expect(
      no.runner.sendTo({ conversationId: CHAT, kind: "agent_chat", title: "Q3", lastActivityAt: "" }),
    ).rejects.toBe(refusal);
    expect(no.deps.handOff).not.toHaveBeenCalled();
    expect(no.pushes).toEqual([]);
  });
});

describe("Open, panel, window, Go to message (UI-SPEC § 11.4)", () => {
  it("Open in panel pins a file dock item", () => {
    const f = fakes(sandbox());
    f.runner.run("panel");
    expect(f.deps.pinToDock).toHaveBeenCalledWith({
      kind: "file",
      root: "sandbox",
      ref: "reports/q3.md",
      agentId: NOVA,
    });
    expect(f.toasts).toEqual([]);
  });

  it("Open in window uses openFileWindow", () => {
    const f = fakes(sandbox());
    f.runner.run("window");
    expect(f.deps.openWindow).toHaveBeenCalledWith({ root: "sandbox", agentId: NOVA, ref: "reports/q3.md" });
  });

  it("Open goes to the Files URL in Files and asks the shared viewer elsewhere; Go to message uses the permalink", async () => {
    const files = fakes(sandbox());
    files.runner.run("open");
    expect(files.pushes).toEqual([filesPath(NOVA, "sandbox", "reports/q3.md")]);
    expect(files.deps.requestViewer).not.toHaveBeenCalled();

    const opener = { returnFocus: null, openedFrom: null };
    const fromChat = { conversationId: CHAT, title: "Nova", canPost: true };
    const chat = fakes(attachment(), ctx({ host: "chat", openedFrom: fromChat }));
    chat.runner.run("open", opener);
    expect(chat.deps.requestViewer).toHaveBeenCalledWith(
      { root: "attachment", agentId: NOVA, ref: ATT },
      { returnFocus: null, openedFrom: fromChat },
    );
    expect(chat.pushes).toEqual([]);

    expect(goToMessagePath({ conversationId: CHANNEL, messageId: MSG }, [CHANNEL])).toBe(
      `/chat/${CHANNEL}?m=${MSG}`,
    );
    expect(goToMessagePath({ conversationId: CHANNEL.toUpperCase(), messageId: MSG }, [CHANNEL])).toBe(
      `/chat/${CHANNEL.toUpperCase()}?m=${MSG}`,
    );
    expect(goToMessagePath({ conversationId: CHAT, messageId: MSG }, [CHANNEL])).toBe(
      `/chat/dm/${CHAT}?m=${MSG}`,
    );

    const go = fakes(attachment());
    go.runner.run("go");
    await settle();
    expect(go.pushes).toEqual([`/chat/dm/${CHAT}?m=${MSG}`]);
  });

  it("Ask opens the file first when it is not open, then focuses the Ask field", () => {
    const outside = fakes(attachment(), ctx({ host: "chat" }));
    outside.runner.run("ask");
    expect(outside.deps.requestViewer).toHaveBeenCalledTimes(1);
    expect(outside.deps.focusAsk).toHaveBeenCalledTimes(1);

    const inside = fakes(attachment(), ctx({ host: "dialog", inViewer: true }));
    inside.runner.run("ask");
    expect(inside.deps.requestViewer).not.toHaveBeenCalled();
    expect(inside.deps.focusAsk).toHaveBeenCalledTimes(1);
  });

  it("dialog items open their dialog; Download and Copy path say how it went", async () => {
    for (const id of ["memory", "send", "rename", "move", "delete"] as const) {
      const f = fakes(saved());
      f.runner.run(id);
      expect(f.deps.openDialog).toHaveBeenCalledWith(id);
    }

    const dl = fakes(saved());
    dl.ops.download.mockRejectedValueOnce(new ApiRequestError(500, "boom", "x"));
    dl.runner.run("download");
    await settle();
    expect(dl.ops.download).toHaveBeenCalledWith(saved());
    expect(dl.toasts).toEqual([{ kind: "error", message: "Couldn't download “q3.md”. Try again." }]);
    const off = fakes(saved());
    off.ops.download.mockRejectedValueOnce(new ApiRequestError(0, "network_error", "x"));
    off.runner.run("download");
    await settle();
    expect(off.toasts).toEqual([
      { kind: "error", message: "You're offline. Try again when you're back online." },
    ]);

    const copy = fakes(memory());
    copy.runner.run("copy-path");
    await settle();
    expect(copy.ops.copyText).toHaveBeenCalledWith("notes/a.md");
    expect(copy.toasts).toEqual([{ kind: "success", message: "Path copied" }]);
    const noCopy = fakes(memory());
    noCopy.ops.copyText.mockRejectedValueOnce(new Error("denied"));
    noCopy.runner.run("copy-path");
    await settle();
    expect(noCopy.toasts).toEqual([{ kind: "error", message: "Couldn't copy the path." }]);
  });
});

describe("Rename, Move, Delete per root (UI-SPEC § 11.4-11.6, § 11.9)", () => {
  it("rename of a Saved file PATCHes { name }; move and delete toast their outcome", async () => {
    const f = fakes(saved());
    await f.runner.rename("q4.md");
    expect(f.ops.renameSaved).toHaveBeenCalledWith(SAVED_ID, "q4.md");
    expect(f.toasts).toEqual([{ kind: "success", message: "Renamed to “q4.md”" }]);

    const top = fakes(saved(), ctx(), { folder: "contracts/" });
    await top.runner.move("");
    expect(top.ops.moveSaved).toHaveBeenCalledWith(SAVED_ID, "");
    expect(top.toasts).toEqual([{ kind: "success", message: "Moved to Saved" }]);
    const sub = fakes(saved());
    await sub.runner.move("contracts/");
    expect(sub.ops.moveSaved).toHaveBeenCalledWith(SAVED_ID, "contracts/");
    expect(sub.toasts).toEqual([{ kind: "success", message: "Moved to Saved › contracts" }]);

    const del = fakes(saved());
    await del.runner.remove();
    expect(del.ops.deleteSaved).toHaveBeenCalledWith(SAVED_ID);
    expect(del.toasts).toEqual([{ kind: "success", message: "Deleted “q3.md”" }]);
  });

  it("a name taken in the folder rejects with the root's sentence for the dialog", async () => {
    const f = fakes(saved());
    f.ops.renameSaved.mockRejectedValueOnce(new ApiRequestError(409, "saved_name_taken", "taken"));
    await expect(f.runner.rename("b.md")).rejects.toThrow("A file with this name is already here.");
    expect(f.toasts).toEqual([]);

    const m = fakes(sandbox(), ctx(), { folder: "reports/", rootLabel: "Sandbox (/workspace)" });
    m.ops.moveSandbox.mockRejectedValueOnce(new ApiRequestError(409, "sandbox_target_exists", "exists"));
    await expect(m.runner.move("archive/")).rejects.toThrow("A file with this name is already in archive.");

    const gone = fakes(saved());
    gone.ops.deleteSaved.mockRejectedValueOnce(new ApiRequestError(404, "not_found", "gone"));
    await expect(gone.runner.remove()).rejects.toThrow("This file isn't available anymore.");

    // Anything else reaches the dialog as it is (the dialog shows its own fallback or the offline sentence).
    const raw = new ApiRequestError(0, "network_error", "x");
    const off = fakes(saved());
    off.ops.renameSaved.mockRejectedValueOnce(raw);
    await expect(off.runner.rename("q9.md")).rejects.toBe(raw);
  });

  it("sandbox and memory acts go through their own routes", async () => {
    const sb = fakes(sandbox(), ctx(), { folder: "reports/", rootLabel: "Sandbox (/workspace)" });
    await sb.runner.rename("q4.md");
    expect(sb.ops.moveSandbox).toHaveBeenCalledWith("reports/q3.md", "reports/q4.md");
    await sb.runner.move("");
    expect(sb.ops.moveSandbox).toHaveBeenLastCalledWith("reports/q3.md", "q3.md");
    await sb.runner.move("archive/2026/");
    expect(sb.ops.moveSandbox).toHaveBeenLastCalledWith("reports/q3.md", "archive/2026/q3.md");
    await sb.runner.remove();
    expect(sb.ops.deleteSandbox).toHaveBeenCalledWith("reports/q3.md");
    expect(sb.toasts.map((t) => t.message)).toEqual([
      "Renamed to “q4.md”",
      "Moved to Sandbox",
      "Moved to archive › 2026",
      "Deleted “q3.md”",
    ]);

    const mem = fakes(memory(), ctx(), { folder: "notes/", rootLabel: "Personal" });
    await mem.runner.rename("b.md");
    expect(mem.ops.memoryFile).toHaveBeenCalledWith(SCOPE, "notes/a.md");
    expect(mem.ops.renameMemory).toHaveBeenCalledWith({
      fileId: FILE_ID,
      path: "notes/b.md",
      expectedVersion: 4,
      from: "notes/a.md",
    });
    await mem.runner.move("");
    expect(mem.ops.renameMemory).toHaveBeenLastCalledWith({
      fileId: FILE_ID,
      path: "a.md",
      expectedVersion: 4,
      from: "notes/a.md",
    });
    await mem.runner.remove();
    expect(mem.ops.deleteMemory).toHaveBeenCalledWith({
      fileId: FILE_ID,
      scopeId: SCOPE,
      path: "notes/a.md",
      expectedVersion: 4,
    });
    expect(mem.toasts.map((t) => t.message)).toEqual([
      "Renamed to “b.md”",
      "Moved to Personal",
      "Deleted “a.md”",
    ]);
    mem.ops.renameMemory.mockRejectedValueOnce(new ApiRequestError(409, "memory_path_exists", "x"));
    await expect(mem.runner.rename("c.md")).rejects.toThrow("A file with this name already exists.");
  });

  it("a delete from the open file's viewer in Files drops the file from the URL (its folder opens)", async () => {
    const inViewer = ctx({ inViewer: true });
    const top = fakes(saved(), inViewer);
    await top.runner.remove();
    expect(top.pushes).toEqual([`/agent/${NOVA}/files/saved`]);
    const sub = fakes(saved(), inViewer, { folder: "contracts/2026/" });
    await sub.runner.remove();
    expect(sub.pushes).toEqual([`/agent/${NOVA}/files/saved/contracts/2026/`]);
    const sb = fakes(sandbox(), inViewer);
    await sb.runner.remove();
    expect(sb.pushes).toEqual([`/agent/${NOVA}/files/sandbox/reports/`]);
    const mem = fakes(memory(), inViewer);
    await mem.runner.remove();
    expect(mem.pushes).toEqual([`/agent/${NOVA}/files/memory/${SCOPE}/notes/`]);
    const memTop = fakes(
      memory({ locator: { root: "memory", agentId: NOVA, ref: `${SCOPE}/a.md` } }),
      inViewer,
    );
    await memTop.runner.remove();
    expect(memTop.pushes).toEqual([`/agent/${NOVA}/files/memory/${SCOPE}`]);

    // A row's menu (another file may be open), another host, or a refused delete: no navigation.
    const row = fakes(saved());
    await row.runner.remove();
    expect(row.pushes).toEqual([]);
    const dock = fakes(saved(), ctx({ host: "dock", inViewer: true }));
    await dock.runner.remove();
    expect(dock.pushes).toEqual([]);
    const gone = fakes(saved(), inViewer);
    gone.ops.deleteSaved.mockRejectedValueOnce(new ApiRequestError(404, "not_found", "gone"));
    await expect(gone.runner.remove()).rejects.toThrow();
    expect(gone.pushes).toEqual([]);
  });

  it("validateName uses the siblings of the item's folder", () => {
    const f = fakes(saved());
    expect(f.runner.validateName("b.md")).toBe("A file with this name is already here.");
    expect(f.runner.validateName("new.md")).toBeNull();
    // Its own name is not a clash (the dialog keeps Rename off until it changes).
    expect(f.runner.validateName("q3.md")).toBeNull();
    expect(f.runner.validateName("a/b")).toBe("Names can't contain / or \\.");

    const mem = fakes(memory(), ctx(), { siblingNames: () => ["a.md", "b.md"] });
    expect(mem.runner.validateName("b.md")).toBe("A file with this name already exists.");
    expect(mem.runner.validateName("c.txt")).not.toBeNull();
    expect(mem.runner.validateName("c.md")).toBeNull();
  });
});

describe("Mark as reviewed (07.26 D-17, U-11; UI-SPEC § 5.2)", () => {
  const flagged = (over: Partial<FileItem> = {}) => memory({ outsideContent: true, ...over });

  it("Mark as reviewed opens the confirm dialog and posts /memory/files/:id/reviewed", async () => {
    const f = fakes(flagged());
    f.runner.run("review");
    expect(f.deps.openDialog).toHaveBeenCalledWith("review");
    expect(f.ops.memoryFile).not.toHaveBeenCalled();
    expect(f.ops.markMemoryReviewed).not.toHaveBeenCalled();

    await f.runner.markReviewed();
    expect(f.ops.memoryFile).toHaveBeenCalledWith(SCOPE, "notes/a.md");
    expect(f.ops.markMemoryReviewed).toHaveBeenCalledWith(FILE_ID);
    expect(f.toasts).toEqual([{ kind: "success", message: "Marked as reviewed" }]);
  });

  it("a 404 says the file isn't available; any other failure, Couldn't mark it as reviewed.; offline, offline", async () => {
    const gone = fakes(flagged());
    gone.ops.markMemoryReviewed.mockRejectedValueOnce(new ApiRequestError(404, "not_found", "gone"));
    await expect(gone.runner.markReviewed()).rejects.toThrow("This file isn't available anymore.");
    const lookup = fakes(flagged());
    lookup.ops.memoryFile.mockRejectedValueOnce(new ApiRequestError(404, "not_found", "gone"));
    await expect(lookup.runner.markReviewed()).rejects.toThrow("This file isn't available anymore.");
    expect(lookup.ops.markMemoryReviewed).not.toHaveBeenCalled();

    for (const err of [
      new ApiRequestError(500, "boom", "x"),
      new ApiRequestError(403, "forbidden", "x"),
      new Error("x"),
    ]) {
      const f = fakes(flagged());
      f.ops.markMemoryReviewed.mockRejectedValueOnce(err);
      await expect(f.runner.markReviewed()).rejects.toThrow("Couldn't mark it as reviewed. Try again.");
      expect(f.toasts).toEqual([]);
    }

    const off = fakes(flagged());
    off.ops.markMemoryReviewed.mockRejectedValueOnce(new ApiRequestError(0, "network_error", "x"));
    await expect(off.runner.markReviewed()).rejects.toThrow(
      "You're offline. Try again when you're back online.",
    );
  });

  it("the hook's op posts /api/v1/memory/files/<id>/reviewed and invalidates the scope's files and the file", async () => {
    const answer = {
      id: FILE_ID,
      scopeId: SCOPE,
      path: "notes/a.md",
      version: 4,
      bytes: 12,
      updatedAt: "2026-12-11T10:00:00.000Z",
      updatedBy: { kind: "user" as const, id: NOVA, displayName: "Ana", onBehalfOf: null },
      outsideContent: false,
      content: "# A\n",
      viewerCan: ["read" as const, "write" as const],
    };
    vi.mocked(api.post).mockResolvedValueOnce(answer);
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    await expect(markMemoryFileReviewed(qc, FILE_ID)).resolves.toEqual(answer);
    expect(api.post).toHaveBeenCalledWith(
      `/api/v1/memory/files/${FILE_ID}/reviewed`,
      expect.objectContaining({ schema: MemoryFile }),
    );
    const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(memoryKeys.files(SCOPE));
    expect(keys).toContainEqual(memoryKeys.file(SCOPE, "notes/a.md"));
  });
});

describe("Save to memory (D-32, UI-SPEC § 11.7)", () => {
  it("ensures the Personal scope with the agent, creates the file and toasts with Open", async () => {
    const f = fakes(attachment({ name: "notes.txt" }));
    await f.runner.saveToMemory({ folder: "inbox/", name: "notes.md" });
    expect(f.ops.ensurePersonalScope).toHaveBeenCalledWith(NOVA);
    expect(f.ops.readText).toHaveBeenCalled();
    expect(f.ops.createMemoryFile).toHaveBeenCalledWith({
      scopeId: SCOPE,
      path: "inbox/notes.md",
      content: "# Notes",
    });
    expect(f.toasts[0]?.message).toBe("Saved to your memory as “inbox/notes.md”");
    f.toasts[0]?.action?.onClick();
    expect(f.pushes).toEqual([filesPath(NOVA, "memory", `${SCOPE}/inbox/notes.md`)]);

    // Memory's refusal reaches the dialog untouched (it shows the secret strip or memory's sentence).
    const no = fakes(attachment({ name: "notes.txt" }));
    const secret = new ApiRequestError(422, "secret_detected", "x");
    no.ops.createMemoryFile.mockRejectedValueOnce(secret);
    await expect(no.runner.saveToMemory({ folder: "", name: "notes.md" })).rejects.toBe(secret);
    expect(no.toasts).toEqual([]);
  });
});

describe("the viewer request (D-24, D-41)", () => {
  beforeEach(() => closeFileViewer());

  it("one request at a time, closed by its host", () => {
    const a = { root: "attachment" as const, agentId: NOVA, ref: ATT };
    const b = { root: "saved" as const, agentId: NOVA, ref: SAVED_ID };
    const opener1 = { returnFocus: null, openedFrom: null };
    const opener2 = {
      returnFocus: null,
      openedFrom: { conversationId: CHAT, title: "Nova", canPost: true },
      attachment: copied,
    };
    requestFileViewer(a, opener1);
    requestFileViewer(b, opener2);
    const { request } = useFileViewerRequestStore.getState();
    expect(request?.locator).toEqual(b);
    expect(request?.opener).toBe(opener2);
    expect(request?.opener.openedFrom).toEqual({ conversationId: CHAT, title: "Nova", canPost: true });
    expect(request?.opener.attachment).toBe(copied);
    closeFileViewer();
    expect(useFileViewerRequestStore.getState().request).toBeNull();
  });
});
