// 07.25 (D-24, D-48): "Open in window" for one file on the desktop app. The renderer passes only an agent id, a root
// and a root-relative ref; the main process builds the installed destination itself and keeps one window per file. Tested
// without Electron: the window factory is injected.
import { describe, expect, it, vi } from "vitest";
import type { ChatWindowHandle } from "./chat-window";
import { createFileWindows, FILE_WINDOW_OPTIONS, fileWindowUrl } from "./file-window";

const AGENT = "0b6f2a4e-6a1d-4c7e-9a2b-3f1e5d7c9a10";
const OTHER_AGENT = "7d3c1b2a-0e9f-4a8b-8c7d-6e5f4a3b2c1d";
const FILE_ID = "3e1f5d7c-9a10-4b6f-8a4e-6a1d4c7e9a2b";
const ORIGIN = "https://ocw.example.com";

describe("fileWindowUrl", () => {
  it("accepts only an opaque, positive-version Shared projection on the configured origin", () => {
    const shared = { root: "shared", itemId: FILE_ID, generation: 3, version: 9 };
    expect(fileWindowUrl(ORIGIN, shared)).toBe(`/agent/files/shared/${FILE_ID}/3/9?window=1`);
    for (const patch of [
      { agentId: AGENT },
      { version: 0 },
      { generation: "3" },
      { ref: "other" },
      { itemId: "private" },
      { version: 2147483648 },
      { root: "saved" },
    ])
      expect(fileWindowUrl(ORIGIN, { ...shared, ...patch })).toBeNull();
  });
  it("builds the agent files path in window mode with each segment encoded", () => {
    expect(fileWindowUrl(ORIGIN, { agentId: AGENT, root: "sandbox", ref: "reports/q 3.html" })).toBe(
      `/agent/${AGENT}/files/sandbox/reports/q%203.html?window=1`,
    );
    expect(
      fileWindowUrl(ORIGIN, { agentId: AGENT, root: "memory", ref: `${OTHER_AGENT}/notes/plan.md` }),
    ).toBe(`/agent/${AGENT}/files/memory/${OTHER_AGENT}/notes/plan.md?window=1`);
    expect(fileWindowUrl(ORIGIN, { agentId: AGENT, root: "saved", ref: FILE_ID })).toBe(
      `/agent/${AGENT}/files/saved/${FILE_ID}?window=1`,
    );
    // Characters that would change the URL's meaning stay inside their segment.
    expect(fileWindowUrl(ORIGIN, { agentId: AGENT, root: "sandbox", ref: "a%2Fb/c&d=e;f.html" })).toBe(
      `/agent/${AGENT}/files/sandbox/a%252Fb/c%26d%3De%3Bf.html?window=1`,
    );
  });

  it("maps the attachment root to uploads", () => {
    expect(fileWindowUrl(ORIGIN, { agentId: AGENT, root: "attachment", ref: FILE_ID })).toBe(
      `/agent/${AGENT}/files/uploads/${FILE_ID}?window=1`,
    );
    expect(fileWindowUrl(ORIGIN, { agentId: AGENT, root: "uploads", ref: FILE_ID })).toBe(
      `/agent/${AGENT}/files/uploads/${FILE_ID}?window=1`,
    );
  });

  it("writes the agent id in lowercase", () => {
    expect(fileWindowUrl(ORIGIN, { agentId: AGENT.toUpperCase(), root: "sandbox", ref: "a.md" })).toBe(
      `/agent/${AGENT}/files/sandbox/a.md?window=1`,
    );
  });

  it("drops the origin's path, query and fragment", () => {
    for (const origin of [`${ORIGIN}/`, `${ORIGIN}/some/path`, `${ORIGIN}/app?x=1#frag`]) {
      expect(fileWindowUrl(origin, { agentId: AGENT, root: "sandbox", ref: "a.md" })).toBe(
        `/agent/${AGENT}/files/sandbox/a.md?window=1`,
      );
    }
  });

  it("is null without an origin, with a non-http origin or with invalid args", () => {
    const args = { agentId: AGENT, root: "sandbox", ref: "a.md" } as const;
    for (const origin of [null, "", "not a url", "file:///Applications/OCW.app", "javascript:alert(1)"]) {
      expect(fileWindowUrl(origin, args)).toBeNull();
    }
    for (const bad of [
      { ...args, ref: "../x" },
      { ...args, ref: "/abs" },
      { ...args, ref: "a?window=0" },
      { ...args, root: "workspace" },
      { ...args, agentId: "x" },
      { ...args, url: "https://evil.example" },
      "https://evil.example/agent/x/files/sandbox/a",
      null,
    ]) {
      expect(fileWindowUrl(ORIGIN, bad)).toBeNull();
    }
  });
});

describe("FILE_WINDOW_OPTIONS (UI-SPEC § 3.3.3)", () => {
  it("is 720 × 860, at least 360 × 480, with minimal chrome", () => {
    expect(FILE_WINDOW_OPTIONS).toMatchObject({
      width: 720,
      height: 860,
      minWidth: 360,
      minHeight: 480,
      autoHideMenuBar: true,
    });
  });

  it("carries no web preferences or preload (the main process adds the hardened ones)", () => {
    expect(FILE_WINDOW_OPTIONS).not.toHaveProperty("webPreferences");
  });
});

/** A fake window: records focus/close calls and lets the test fire `closed`. */
function fakeWindow() {
  let onClosed: (() => void) | null = null;
  let destroyed = false;
  let minimized = false;
  const win = {
    focus: vi.fn(),
    show: vi.fn(),
    restore: vi.fn(() => {
      minimized = false;
    }),
    isMinimized: () => minimized,
    isDestroyed: () => destroyed,
    close: vi.fn(() => {
      destroyed = true;
      onClosed?.();
    }),
    once: vi.fn((event: "closed", listener: () => void) => {
      if (event === "closed") onClosed = listener;
    }),
  } satisfies ChatWindowHandle;
  return {
    win,
    fireClosed: () => {
      destroyed = true;
      onClosed?.();
    },
    minimize: () => {
      minimized = true;
    },
  };
}

function registry(origin: string | null = ORIGIN) {
  const made: ReturnType<typeof fakeWindow>[] = [];
  const create = vi.fn((_url: string) => {
    const w = fakeWindow();
    made.push(w);
    return w.win;
  });
  const fileWindows = createFileWindows({ create, origin: () => origin });
  return { fileWindows, create, made };
}

const REPORT = { agentId: AGENT, root: "sandbox", ref: "reports/q3.html" } as const;
const NOTES = { agentId: AGENT, root: "memory", ref: `${OTHER_AGENT}/notes/plan.md` } as const;

describe("createFileWindows: one window per file (D-24)", () => {
  it("opens a new window on the built URL", () => {
    const { fileWindows, create } = registry();
    expect(fileWindows.open(REPORT)).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(`/agent/${AGENT}/files/sandbox/reports/q3.html?window=1`);
  });

  it("a second open of the same file focuses it (any agent id letter case, attachment = uploads)", () => {
    const { fileWindows, create, made } = registry();
    fileWindows.open(REPORT);
    expect(fileWindows.open(REPORT)).toEqual({ ok: true, focused: true });
    expect(fileWindows.open({ ...REPORT, agentId: AGENT.toUpperCase() })).toEqual({
      ok: true,
      focused: true,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(made[0]?.win.focus).toHaveBeenCalledTimes(2);

    fileWindows.open({ agentId: AGENT, root: "uploads", ref: FILE_ID });
    expect(fileWindows.open({ agentId: AGENT, root: "attachment", ref: FILE_ID })).toEqual({
      ok: true,
      focused: true,
    });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("restores a minimised window before focusing it", () => {
    const { fileWindows, made } = registry();
    fileWindows.open(REPORT);
    made[0]?.minimize();
    fileWindows.open(REPORT);
    expect(made[0]?.win.restore).toHaveBeenCalledTimes(1);
    expect(made[0]?.win.focus).toHaveBeenCalledTimes(1);
  });

  it("another file opens a second window", () => {
    const { fileWindows, create } = registry();
    fileWindows.open(REPORT);
    expect(fileWindows.open(NOTES)).toEqual({ ok: true, focused: false });
    expect(fileWindows.open({ ...REPORT, agentId: OTHER_AGENT })).toEqual({ ok: true, focused: false });
    expect(fileWindows.open({ ...REPORT, root: "memory" })).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(4);
  });

  it("makes a new window once the old one closed", () => {
    const { fileWindows, create, made } = registry();
    fileWindows.open(REPORT);
    made[0]?.fireClosed();
    expect(fileWindows.open(REPORT)).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("never focuses a destroyed window that missed its closed event", () => {
    const { fileWindows, create, made } = registry();
    fileWindows.open(REPORT);
    const first = made[0];
    if (!first) throw new Error("no window");
    first.win.isDestroyed = () => true;
    expect(fileWindows.open(REPORT)).toEqual({ ok: true, focused: false });
    expect(first.win.focus).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("a late closed of a replaced window never forgets its replacement", () => {
    const { fileWindows, create, made } = registry();
    fileWindows.open(REPORT);
    const first = made[0];
    if (!first) throw new Error("no window");
    first.win.isDestroyed = () => true;
    fileWindows.open(REPORT);
    first.fireClosed();
    expect(fileWindows.open(REPORT)).toEqual({ ok: true, focused: true });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("opens nothing with no configured server", () => {
    const { fileWindows, create } = registry(null);
    expect(fileWindows.open(REPORT)).toEqual({ ok: false, reason: "no_server" });
    expect(create).not.toHaveBeenCalled();
  });

  it("throws on a forged payload before any window exists", () => {
    const { fileWindows, create } = registry();
    for (const bad of [
      { ...REPORT, ref: "../x" },
      { ...REPORT, ref: "a/../../etc/passwd" },
      { ...REPORT, root: "workspace" },
      { ...REPORT, url: "https://evil.example" },
      "https://evil.example/agent/x/files/sandbox/a",
      null,
      undefined,
    ]) {
      expect(() => fileWindows.open(bad)).toThrow();
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("closeAll closes every window", () => {
    const { fileWindows, create, made } = registry();
    fileWindows.open(REPORT);
    fileWindows.open(NOTES);
    fileWindows.closeAll();
    expect(made[0]?.win.close).toHaveBeenCalledTimes(1);
    expect(made[1]?.win.close).toHaveBeenCalledTimes(1);
    expect(fileWindows.open(REPORT)).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(3);
  });
});
