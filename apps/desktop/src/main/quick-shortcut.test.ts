import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  createQuickShortcut,
  defaultQuickShortcut,
  QUICK_SHORTCUTS,
  quickShortcutMenu,
} from "./quick-shortcut";

function fake() {
  const listeners = new Map<string, () => void>();
  const blocked = new Set<string>();
  return {
    listeners,
    blocked,
    register(key: string, callback: () => void) {
      if (blocked.has(key)) return false;
      listeners.set(key, callback);
      return true;
    },
    isRegistered: (key: string) => listeners.has(key),
    unregister: (key: string) => {
      listeners.delete(key);
    },
  };
}
it("uses the closed platform menu with a Windows-safe default", () => {
  expect(defaultQuickShortcut("darwin")).toBe("Alt+Space");
  for (const p of ["linux", "win32"] as const) expect(defaultQuickShortcut(p)).toBe("Control+Alt+Space");
  expect(QUICK_SHORTCUTS.win32).not.toContain("Alt+Space");
  expect(quickShortcutMenu("darwin", "Off", "in_use").map((i) => i.label)).toEqual([
    "Shortcut in use by another app",
    "Option+Space",
    "Control+Option+Space",
    "Command+Shift+Space",
    "Off",
  ]);
});
it("does not register before onboarding, keeps the previous binding on collision and only unregisters its own", () => {
  const hotkeys = fake(),
    toggle = vi.fn(),
    changed = vi.fn();
  const quick = createQuickShortcut({ platform: "darwin", hotkeys, toggle, changed });
  quick.start(false);
  expect(hotkeys.listeners.size).toBe(0);
  quick.start(true);
  hotkeys.listeners.get("Alt+Space")?.();
  expect(toggle).toHaveBeenCalledOnce();
  hotkeys.blocked.add("Control+Alt+Space");
  quick.choose("Control+Alt+Space");
  expect(quick.current()).toBe("Alt+Space");
  expect(quick.state()).toBe("in_use");
  expect(hotkeys.listeners.has("Alt+Space")).toBe(true);
  quick.choose("Command+Shift+Space");
  expect([...hotkeys.listeners.keys()]).toEqual(["Command+Shift+Space"]);
  quick.choose("Off");
  expect(hotkeys.listeners.size).toBe(0);
  quick.dispose();
});
it("handles an unavailable desktop and unresolved Linux portal without stealing the previous key", () => {
  vi.useFakeTimers();
  try {
    const hotkeys = fake();
    const quick = createQuickShortcut({ platform: "linux", hotkeys, toggle: vi.fn(), changed: vi.fn() });
    quick.start(true);
    hotkeys.isRegistered = (key) => key !== "Alt+Space";
    quick.choose("Alt+Space");
    vi.advanceTimersByTime(5000);
    expect(quick.state()).toBe("unavailable");
    expect(quick.current()).toBe("Control+Alt+Space");
    expect(quickShortcutMenu("linux", quick.current(), quick.state())[0]?.label).toBe("Shortcut unavailable");
    hotkeys.register = () => {
      throw new Error("blocked");
    };
    quick.choose("Control+Shift+Space");
    expect(quick.state()).toBe("in_use");
    quick.dispose();
    expect(hotkeys.listeners.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("does not replace a working Linux binding until a portal confirms the requested accelerator", () => {
  const hotkeys = fake();
  const quick = createQuickShortcut({
    platform: "linux",
    hotkeys,
    portal: true,
    toggle: vi.fn(),
    changed: vi.fn(),
  });
  quick.start(true);
  expect(quick.current()).toBe("Off");
  quick.resolved({ accelerator: "Control+Alt+Space", bound: true });
  expect(quick.current()).toBe("Control+Alt+Space");
  quick.choose("Control+Shift+Space");
  quick.resolved({ accelerator: "Alt+Space", bound: true });
  expect(quick.current()).toBe("Control+Alt+Space");
  quick.resolved({ accelerator: "Control+Shift+Space", bound: false });
  expect(quick.state()).toBe("in_use");
  expect([...hotkeys.listeners.keys()]).toEqual(["Control+Alt+Space"]);
  quick.dispose();
});

it("uses the installed reverse-DNS desktop identity for the Linux shortcut portal", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    desktopName?: string;
  };
  const builder = readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8");
  const appId = /^appId: (\S+)$/mu.exec(builder)?.[1];
  expect(appId).toMatch(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,}$/u);
  expect(manifest.desktopName).toBe(`${appId}.desktop`);
  expect(builder).toMatch(/^ {2}syncDesktopName: true$/mu);
});
