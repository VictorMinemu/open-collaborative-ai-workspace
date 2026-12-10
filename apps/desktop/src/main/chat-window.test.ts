// 07.23 (D-06, D-18): "Open in a window" on the desktop app. The renderer passes only a conversation id; the main
// process builds the same-origin URL itself and keeps one window per chat. Tested without Electron: the window
// factory is injected.
import { describe, expect, it, vi } from "vitest";
import { CHAT_WINDOW_OPTIONS, type ChatWindowHandle, chatWindowUrl, createChatWindows } from "./chat-window";

const ID = "0b6f2a4e-6a1d-4c7e-9a2b-3f1e5d7c9a10";
const OTHER = "7d3c1b2a-0e9f-4a8b-8c7d-6e5f4a3b2c1d";

describe("chatWindowUrl", () => {
  it("builds the fixed agent chat path on the web origin, in window mode", () => {
    expect(chatWindowUrl("https://ocw.example.com", ID)).toBe(
      `https://ocw.example.com/agent/c/${ID}?window=1`,
    );
  });

  it("normalises an origin with a trailing slash, a path, a query or a fragment to the origin", () => {
    for (const origin of [
      "https://ocw.example.com/",
      "https://ocw.example.com/some/path",
      "https://ocw.example.com/app?x=1#frag",
    ]) {
      expect(chatWindowUrl(origin, ID)).toBe(`https://ocw.example.com/agent/c/${ID}?window=1`);
    }
    expect(chatWindowUrl("http://localhost:3000", ID)).toBe(`http://localhost:3000/agent/c/${ID}?window=1`);
  });

  it("writes the id in lowercase", () => {
    expect(chatWindowUrl("https://ocw.example.com", ID.toUpperCase())).toBe(
      `https://ocw.example.com/agent/c/${ID}?window=1`,
    );
  });

  it("is null with no configured origin, an unreadable one or a non-web scheme", () => {
    expect(chatWindowUrl(null, ID)).toBeNull();
    expect(chatWindowUrl("", ID)).toBeNull();
    expect(chatWindowUrl("not a url", ID)).toBeNull();
    expect(chatWindowUrl("file:///Applications/OCW.app", ID)).toBeNull();
    expect(chatWindowUrl("javascript:alert(1)", ID)).toBeNull();
  });

  it("is null for anything that is not a conversation id (never a path or a URL)", () => {
    for (const bad of ["", "../x", "https://evil.example/agent/c/1", `${ID}?window=0`, `${ID}/../../x`]) {
      expect(chatWindowUrl("https://ocw.example.com", bad)).toBeNull();
    }
  });
});

describe("CHAT_WINDOW_OPTIONS (UI-SPEC § 7.6)", () => {
  it("is 480 × 760, at least 360 × 480, with minimal chrome", () => {
    expect(CHAT_WINDOW_OPTIONS).toMatchObject({
      width: 480,
      height: 760,
      minWidth: 360,
      minHeight: 480,
      autoHideMenuBar: true,
    });
  });

  it("carries no web preferences or preload (the main process adds the hardened ones)", () => {
    expect(CHAT_WINDOW_OPTIONS).not.toHaveProperty("webPreferences");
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

function registry(origin: string | null = "https://ocw.example.com") {
  const made: ReturnType<typeof fakeWindow>[] = [];
  const create = vi.fn((_url: string) => {
    const w = fakeWindow();
    made.push(w);
    return w.win;
  });
  const chatWindows = createChatWindows({ create, origin: () => origin });
  return { chatWindows, create, made };
}

describe("createChatWindows: one window per chat (D-18)", () => {
  it("opens a new window on the built URL", () => {
    const { chatWindows, create } = registry();
    expect(chatWindows.open(ID)).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(`https://ocw.example.com/agent/c/${ID}?window=1`);
  });

  it("focuses the open window for the same chat instead of making a second one (any letter case)", () => {
    const { chatWindows, create, made } = registry();
    chatWindows.open(ID);
    expect(chatWindows.open(ID)).toEqual({ ok: true, focused: true });
    expect(chatWindows.open(ID.toUpperCase())).toEqual({ ok: true, focused: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(made[0]?.win.focus).toHaveBeenCalledTimes(2);
  });

  it("restores a minimised window before focusing it", () => {
    const { chatWindows, made } = registry();
    chatWindows.open(ID);
    made[0]?.minimize();
    chatWindows.open(ID);
    expect(made[0]?.win.restore).toHaveBeenCalledTimes(1);
    expect(made[0]?.win.focus).toHaveBeenCalledTimes(1);
  });

  it("keeps a separate window per chat", () => {
    const { chatWindows, create } = registry();
    chatWindows.open(ID);
    expect(chatWindows.open(OTHER)).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("makes a new window once the old one closed", () => {
    const { chatWindows, create, made } = registry();
    chatWindows.open(ID);
    made[0]?.fireClosed();
    expect(chatWindows.open(ID)).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("never focuses a destroyed window that missed its closed event", () => {
    const { chatWindows, create, made } = registry();
    chatWindows.open(ID);
    const first = made[0];
    if (!first) throw new Error("no window");
    first.win.isDestroyed = () => true;
    expect(chatWindows.open(ID)).toEqual({ ok: true, focused: false });
    expect(first.win.focus).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("a late closed event of an old window does not forget its replacement", () => {
    const { chatWindows, create, made } = registry();
    chatWindows.open(ID);
    const first = made[0];
    if (!first) throw new Error("no window");
    first.win.isDestroyed = () => true;
    chatWindows.open(ID);
    first.fireClosed();
    expect(chatWindows.open(ID)).toEqual({ ok: true, focused: true });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("opens nothing with no configured server", () => {
    const { chatWindows, create } = registry(null);
    expect(chatWindows.open(ID)).toEqual({ ok: false, reason: "no_server" });
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses anything that is not a conversation id, before any window", () => {
    const { chatWindows, create } = registry();
    for (const bad of ["", "../x", "https://evil.example/agent/c/1", `${ID}?window=0`]) {
      expect(() => chatWindows.open(bad)).toThrow();
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("closeAll closes every open chat window and forgets them", () => {
    const { chatWindows, create, made } = registry();
    chatWindows.open(ID);
    chatWindows.open(OTHER);
    chatWindows.closeAll();
    expect(made[0]?.win.close).toHaveBeenCalledTimes(1);
    expect(made[1]?.win.close).toHaveBeenCalledTimes(1);
    expect(chatWindows.open(ID)).toEqual({ ok: true, focused: false });
    expect(create).toHaveBeenCalledTimes(3);
  });
});
