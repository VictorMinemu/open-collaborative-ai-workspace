import { expect, it, vi } from "vitest";
import {
  createQuickChatWindow,
  isQuickSender,
  mainChatUrl,
  QUICK_CHAT_SIZES,
  QUICK_CHAT_WINDOW_OPTIONS,
  quickChatUrl,
  quickSessionChanged,
} from "./quick-chat-window";

const id = "de900e50-0000-4999-a889-002244000001";
const origin = "https://workspace.example";
it("loads only the fixed window on the configured origin, never an arbitrary path or frame", () => {
  const url = "ocw-app://workspace/login";
  expect(quickChatUrl(`${origin}/x?q=1`)).toBe("/agent/quick?window=quick");
  expect(quickChatUrl("file:///tmp")).toBeNull();
  expect(mainChatUrl(origin, id)).toBe(`/agent/c/${id}`);
  expect(mainChatUrl(origin, "../x")).toBeNull();
  const sender = {};
  const event = { sender, senderFrame: { url, parent: null } };
  expect(isQuickSender(event, sender, origin)).toBe(true);
  expect(isQuickSender(event, {}, origin)).toBe(false);
  expect(isQuickSender({ ...event, senderFrame: { url, parent: {} } }, sender, origin)).toBe(false);
  for (const other of [
    "https://evil.test/agent/quick?window=quick",
    `${origin}/settings`,
    `${origin}/agent/quick?window=quick`,
    `/agent/quick`,
  ])
    expect(isQuickSender({ ...event, senderFrame: { url: other, parent: null } }, sender, origin)).toBe(
      false,
    );
});
it("reuses a single frameless popup, centers on the cursor display and applies a blur grace period", () => {
  vi.useFakeTimers();
  try {
    let enabled = false,
      focused = false;
    const listeners = new Map<string, () => void>();
    const win = {
      isDestroyed: () => false,
      isFocused: () => focused,
      isVisible: () => focused,
      show: vi.fn(),
      close: vi.fn(),
      focus: vi.fn(() => {
        focused = true;
      }),
      hide: vi.fn(() => {
        focused = false;
      }),
      setBounds: vi.fn(),
      on: (name: string, cb: () => void) => listeners.set(name, cb),
    };
    const create = vi.fn(() => win);
    const q = createQuickChatWindow({
      create,
      origin: () => (enabled ? origin : null),
      workArea: () => ({ x: 800, y: 0, width: 1200, height: 800 }),
    });
    expect(QUICK_CHAT_WINDOW_OPTIONS).toMatchObject({
      frame: false,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
    });
    expect(QUICK_CHAT_SIZES).toEqual({
      compact: { width: 640, height: 168 },
      expanded: { width: 640, height: 520 },
    });
    q.toggle();
    expect(create).not.toHaveBeenCalled();
    enabled = true;
    q.toggle();
    expect(create).toHaveBeenCalledOnce();
    expect(win.setBounds).toHaveBeenCalledWith({ x: 1080, y: 316, width: 640, height: 168 });
    q.setSize("expanded");
    expect(win.setBounds).toHaveBeenLastCalledWith({ x: 1080, y: 140, width: 640, height: 520 });
    q.toggle();
    expect(win.hide).toHaveBeenCalledTimes(1);
    q.toggle();
    expect(create).toHaveBeenCalledOnce();
    focused = false;
    listeners.get("blur")?.();
    vi.advanceTimersByTime(299);
    expect(win.hide).toHaveBeenCalledTimes(1);
    focused = true;
    listeners.get("focus")?.();
    vi.advanceTimersByTime(5);
    expect(win.hide).toHaveBeenCalledTimes(1);
    focused = false;
    listeners.get("blur")?.();
    vi.advanceTimersByTime(300);
    expect(win.hide).toHaveBeenCalledTimes(2);
    q.close();
    expect(win.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("discards a quick session on sign-out or account replacement but keeps harmless cookie refreshes", () => {
  const domains = [origin, "https://api.example"];
  const cookie = { name: "ocw.session_token", domain: "workspace.example" };
  expect(quickSessionChanged(domains, cookie, "explicit", true)).toBe(true);
  expect(quickSessionChanged(domains, cookie, "expired-overwrite", true)).toBe(true);
  expect(quickSessionChanged(domains, cookie, "overwrite", true)).toBe(false);
  expect(quickSessionChanged(domains, cookie, "inserted-no-value-change-overwrite", false)).toBe(false);
  expect(quickSessionChanged(domains, cookie, "inserted-no-change-overwrite", false)).toBe(false);
  expect(quickSessionChanged(domains, cookie, "inserted", false)).toBe(true);
  expect(quickSessionChanged(domains, { ...cookie, name: "ocw.other" }, "explicit", true)).toBe(false);
  expect(quickSessionChanged(domains, { ...cookie, domain: "space.example" }, "explicit", true)).toBe(false);
  expect(
    quickSessionChanged(
      domains,
      { name: "__Secure-ocw.session_token", domain: "api.example" },
      "expired",
      true,
    ),
  ).toBe(true);
});
