import { describe, expect, it, vi } from "vitest";
import { fileKeys } from "./file-query-keys";
import type { FileLocator } from "./file-refs";
import {
  FILE_WINDOW_FEATURES,
  fileWindowName,
  fileWindowPath,
  openFileWindow,
  openSharedWindow,
  windowFileRef,
} from "./file-window";

/**
 * 07.25-11 Task 3 (D-24, D-48, R5; T-0725-11-T): "Open in window" for a file. On the desktop app only `{ agentId, root,
 * ref }` crosses the IPC call (plan 13's main process validates it and builds the URL); on the web a same-origin 720 ×
 * 860 popup named per file, so a second open focuses it. An invalid locator never reaches either.
 */

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const ID = "01a11635-d6e7-7c87-9f17-0000000000f1";
const FILE = { root: "sandbox", agentId: BOT, ref: "reports/q3 final.md" } satisfies FileLocator;

it("isolates shared window identity by generation, rejects owner locators and never sends URLs over IPC", async () => {
  const item = { root: "shared", itemId: ID, version: 2, generation: 3 } as const;
  const desktop = vi.fn().mockResolvedValue({ ok: true, focused: false }),
    open = vi.fn().mockReturnValue({});
  expect(await openSharedWindow(item, { openFileWindow: desktop }, open)).toBe("opened");
  expect(desktop).toHaveBeenCalledWith(item);
  expect(open).not.toHaveBeenCalled();
  expect(await openSharedWindow({ ...item, agentId: BOT }, { openFileWindow: desktop }, open)).toBe("failed");
  expect(desktop).toHaveBeenCalledTimes(1);
  await openSharedWindow(item, null, open);
  await openSharedWindow({ ...item, generation: 4 }, null, open);
  expect(open.mock.calls[0]?.[0]).toBe(`/agent/files/shared/${ID}/3/2?window=1`);
  expect(open.mock.calls[0]?.[1]).not.toBe(open.mock.calls[1]?.[1]);
});

describe("fileWindowPath and fileWindowName", () => {
  it("is the Files path of the file in window mode, each segment encoded", () => {
    expect(fileWindowPath(FILE)).toBe(`/agent/${BOT}/files/sandbox/reports/q3%20final.md?window=1`);
    expect(fileWindowPath({ root: "attachment", agentId: BOT, ref: ID })).toBe(
      `/agent/${BOT}/files/uploads/${ID}?window=1`,
    );
  });

  it("names the window per file: stable for one locator, different for another ref, root or agent", () => {
    const name = fileWindowName(FILE);
    expect(name).toMatch(/^ocw-file-[0-9a-f]{16}$/);
    expect(fileWindowName({ ...FILE })).toBe(name);
    expect(fileWindowName({ ...FILE, agentId: BOT.toUpperCase() })).toBe(name);
    expect(fileWindowName({ ...FILE, ref: "reports/q4.md" })).not.toBe(name);
    expect(fileWindowName({ ...FILE, root: "saved", ref: ID })).not.toBe(
      fileWindowName({ ...FILE, root: "attachment", ref: ID }),
    );
    expect(fileWindowName({ ...FILE, agentId: ID })).not.toBe(name);
  });
});

describe("openFileWindow on the desktop app", () => {
  it("passes { agentId, root, ref } only, never a URL", async () => {
    const ipc = vi.fn(async () => ({ ok: true as const, focused: false }));
    const open = vi.fn();
    await expect(openFileWindow(FILE, { openFileWindow: ipc }, open)).resolves.toBe("opened");
    expect(ipc).toHaveBeenCalledWith({ agentId: BOT, root: "sandbox", ref: "reports/q3 final.md" });
    expect(open).not.toHaveBeenCalled();
  });

  it("an open window for the file is focused", async () => {
    const ipc = vi.fn(async () => ({ ok: true as const, focused: true }));
    await expect(openFileWindow(FILE, { openFileWindow: ipc }, vi.fn())).resolves.toBe("focused");
  });

  it("a refusal or an IPC error fails", async () => {
    const noServer = vi.fn(async () => ({ ok: false as const, reason: "no_server" as const }));
    await expect(openFileWindow(FILE, { openFileWindow: noServer }, vi.fn())).resolves.toBe("failed");
    const broken = vi.fn(async () => Promise.reject(new Error("ipc")));
    await expect(openFileWindow(FILE, { openFileWindow: broken }, vi.fn())).resolves.toBe("failed");
  });
});

describe("openFileWindow on the web", () => {
  it("opens a same-origin 720 x 860 popup named for the file", async () => {
    const open = vi.fn(() => ({}) as Window);
    await expect(openFileWindow(FILE, null, open)).resolves.toBe("opened");
    expect(open).toHaveBeenCalledWith(
      fileWindowPath(FILE),
      fileWindowName(FILE),
      "popup,width=720,height=860",
    );
    expect(FILE_WINDOW_FEATURES).toBe("popup,width=720,height=860");
  });

  it("an older desktop build without the call falls back to the popup", async () => {
    const open = vi.fn(() => ({}) as Window);
    await expect(openFileWindow(FILE, {}, open)).resolves.toBe("opened");
    expect(open).toHaveBeenCalledOnce();
  });

  it("a blocked popup is reported", async () => {
    await expect(
      openFileWindow(
        FILE,
        null,
        vi.fn(() => null),
      ),
    ).resolves.toBe("blocked");
  });

  it("refuses an invalid locator before any call", async () => {
    const ipc = vi.fn();
    const open = vi.fn();
    for (const bad of [
      { ...FILE, ref: "../etc/passwd" },
      { ...FILE, ref: "/workspace/a.md" },
      { ...FILE, ref: "reports/" },
      { ...FILE, agentId: null },
      { ...FILE, agentId: "nova" },
      { ...FILE, root: "secrets" },
      { root: "attachment", agentId: BOT, ref: "x" },
    ] as FileLocator[]) {
      await expect(openFileWindow(bad, { openFileWindow: ipc }, open)).resolves.toBe("failed");
      await expect(openFileWindow(bad, null, open)).resolves.toBe("failed");
    }
    expect(ipc).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("windowFileRef (the ?window=1 layout)", () => {
  const path = `/agent/${BOT}/files/sandbox/reports/q3%20final.md`;

  it("is the file of a Files path with window=1", () => {
    expect(windowFileRef(path, "1")).toEqual(FILE);
  });

  it("is null without window=1, off a file, or for a folder", () => {
    expect(windowFileRef(path, null)).toBeNull();
    expect(windowFileRef(path, "true")).toBeNull();
    expect(windowFileRef(`/agent/${BOT}/files`, "1")).toBeNull();
    expect(windowFileRef(`/agent/${BOT}/files/sandbox/reports/`, "1")).toBeNull();
    expect(windowFileRef(`/agent/c/${ID}`, "1")).toBeNull();
  });
});

describe("fileKeys", () => {
  it("Saved's quota and files start with fileKeys.saved, so invalidating Saved refreshes them", () => {
    const prefix = (key: readonly unknown[], of: readonly unknown[]) =>
      of.every((part, i) => key[i] === part);
    expect(prefix(fileKeys.savedQuota, fileKeys.saved)).toBe(true);
    expect(prefix(fileKeys.savedFile(ID), fileKeys.saved)).toBe(true);
    expect(prefix(fileKeys.saved, fileKeys.all)).toBe(true);
    expect(prefix(fileKeys.uploads(BOT, ""), fileKeys.all)).toBe(true);
    expect(prefix(fileKeys.sandboxText(BOT, "a.md"), fileKeys.all)).toBe(true);
    expect(fileKeys.savedFile(ID)).not.toEqual(fileKeys.savedQuota);
  });

  it("keys a file link by its locator, ids case-insensitively", () => {
    expect(fileKeys.link(FILE)).toEqual(fileKeys.link({ ...FILE, agentId: BOT.toUpperCase() }));
    expect(fileKeys.link(FILE)).not.toEqual(fileKeys.link({ ...FILE, ref: "reports/q4.md" }));
    expect(fileKeys.uploads(BOT, "a")).not.toEqual(fileKeys.uploads(BOT, "b"));
  });
});
