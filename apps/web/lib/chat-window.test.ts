import { describe, expect, it, vi } from "vitest";
import {
  CHAT_WINDOW_FEATURES,
  chatWindowName,
  chatWindowPath,
  openChatWindow,
  windowChatId,
} from "./chat-window";

/**
 * 07.23-30 Task 3 (D-06, D-18, T-07.23-30-01; UI-SPEC § 7.6): "Open in a window". On the desktop app only the
 * conversation id crosses the IPC call (plan 04's main process builds the URL); on the web a same-origin popup named per
 * chat, so a second click focuses the open one. A blocked popup is reported so the caller can say so.
 */

const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";

describe("openChatWindow on the desktop app", () => {
  it("passes the id only, never a URL", async () => {
    const desktop = { openChatWindow: vi.fn(async () => ({ ok: true as const, focused: false })) };
    const open = vi.fn();
    await expect(openChatWindow(CHAT, desktop, open)).resolves.toBe("opened");
    expect(desktop.openChatWindow).toHaveBeenCalledWith(CHAT);
    expect(open).not.toHaveBeenCalled();
  });

  it("an open window for the chat is focused", async () => {
    const desktop = { openChatWindow: vi.fn(async () => ({ ok: true as const, focused: true })) };
    await expect(openChatWindow(CHAT, desktop, vi.fn())).resolves.toBe("focused");
  });

  it("a refusal or an IPC error fails", async () => {
    const noServer = {
      openChatWindow: vi.fn(async () => ({ ok: false as const, reason: "no_server" as const })),
    };
    await expect(openChatWindow(CHAT, noServer, vi.fn())).resolves.toBe("failed");
    const broken = { openChatWindow: vi.fn(async () => Promise.reject(new Error("ipc"))) };
    await expect(openChatWindow(CHAT, broken, vi.fn())).resolves.toBe("failed");
  });
});

describe("openChatWindow on the web", () => {
  it("opens a same-origin 480 x 760 popup named for the chat", async () => {
    const open = vi.fn(() => ({}) as Window);
    await expect(openChatWindow(CHAT, null, open)).resolves.toBe("opened");
    expect(open).toHaveBeenCalledWith(
      `/agent/c/${CHAT}?window=1`,
      `ocw-agent-chat-${CHAT}`,
      "popup,width=480,height=760",
    );
    expect(CHAT_WINDOW_FEATURES).toBe("popup,width=480,height=760");
  });

  it("an older desktop build without the call falls back to the popup", async () => {
    const open = vi.fn(() => ({}) as Window);
    await expect(openChatWindow(CHAT, {}, open)).resolves.toBe("opened");
    expect(open).toHaveBeenCalledOnce();
  });

  it("a blocked popup is reported", async () => {
    await expect(
      openChatWindow(
        CHAT,
        null,
        vi.fn(() => null),
      ),
    ).resolves.toBe("blocked");
  });

  it("refuses anything that is not a conversation id, before any call", async () => {
    const desktop = { openChatWindow: vi.fn() };
    const open = vi.fn();
    await expect(openChatWindow("../settings", desktop, open)).resolves.toBe("failed");
    await expect(openChatWindow(`${CHAT}?x=1`, null, open)).resolves.toBe("failed");
    expect(desktop.openChatWindow).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("the path and the name are built from the id", () => {
    expect(chatWindowPath(CHAT)).toBe(`/agent/c/${CHAT}?window=1`);
    expect(chatWindowName(CHAT)).toBe(`ocw-agent-chat-${CHAT}`);
  });
});

describe("windowChatId (the ?window=1 layout)", () => {
  it("is the chat of /agent/c/<id> with window=1", () => {
    expect(windowChatId(`/agent/c/${CHAT}`, "1")).toBe(CHAT);
    expect(windowChatId(`/agent/${BOT}/c/${CHAT}`, "1")).toBe(CHAT);
  });

  it("is null without window=1 or off an agent chat", () => {
    expect(windowChatId(`/agent/c/${CHAT}`, null)).toBeNull();
    expect(windowChatId(`/agent/c/${CHAT}`, "true")).toBeNull();
    expect(windowChatId("/chat", "1")).toBeNull();
    expect(windowChatId(`/agent/${BOT}`, "1")).toBeNull();
    expect(windowChatId("/agent/c/not-an-id", "1")).toBeNull();
  });
});
