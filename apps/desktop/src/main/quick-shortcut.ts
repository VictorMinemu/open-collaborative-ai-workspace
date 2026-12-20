import { z } from "zod";

const keyById = {
  "alt-space": "Alt+Space",
  "ctrl-alt-space": "Control+Alt+Space",
  "cmd-shift-space": "Command+Shift+Space",
  "ctrl-shift-space": "Control+Shift+Space",
  off: "Off",
} as const;
export const QuickShortcutId = z.enum([
  "alt-space",
  "ctrl-alt-space",
  "cmd-shift-space",
  "ctrl-shift-space",
  "off",
]);
export type QuickShortcutId = z.infer<typeof QuickShortcutId>;
type Shortcut = (typeof keyById)[QuickShortcutId];
type ShortcutState = "ready" | "in_use" | "unavailable";
type Platform = "darwin" | "win32" | "linux";
export const QUICK_SHORTCUTS: Record<Platform, readonly Shortcut[]> = {
  darwin: ["Alt+Space", "Control+Alt+Space", "Command+Shift+Space", "Off"],
  win32: ["Control+Alt+Space", "Control+Shift+Space", "Off"],
  linux: ["Control+Alt+Space", "Alt+Space", "Control+Shift+Space", "Off"],
};
function platformOf(p: string): Platform {
  return p === "darwin" || p === "win32" ? p : "linux";
}
export function defaultQuickShortcut(platform: string): Shortcut {
  return platform === "darwin" ? "Alt+Space" : "Control+Alt+Space";
}
function labelFor(platform: string, key: Shortcut) {
  return platform === "darwin" ? key.replace("Alt", "Option") : key.replace("Control", "Ctrl");
}
export function quickShortcutMenu(platform: string, current: Shortcut, state: ShortcutState) {
  const items: { label: string; key?: Shortcut; checked?: boolean }[] = [];
  if (state !== "ready")
    items.push({ label: state === "in_use" ? "Shortcut in use by another app" : "Shortcut unavailable" });
  for (const key of QUICK_SHORTCUTS[platformOf(platform)])
    items.push({ key, label: labelFor(platform, key), checked: key === current });
  return items;
}

interface Shortcuts {
  register: (key: string, callback: () => void) => boolean;
  isRegistered: (key: string) => boolean;
  unregister: (key: string) => void;
}

/** A changed shortcut commits only after the OS accepts it. Never unregister another feature's keys. */
export function createQuickShortcut({
  platform,
  hotkeys,
  toggle,
  changed,
  portal = false,
}: {
  platform: string;
  hotkeys: Shortcuts;
  toggle: () => void;
  changed: (stored?: QuickShortcutId) => void;
  portal?: boolean;
}) {
  let enabled = false;
  let current: Shortcut = "Off";
  let state: ShortcutState = "ready";
  let pending: { key: Shortcut; save: boolean } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const permitted = QUICK_SHORTCUTS[platformOf(platform)];
  const release = (key: Shortcut) => {
    if (key !== "Off") hotkeys.unregister(key);
  };
  function cancel() {
    clearTimeout(timer);
    const p = pending;
    pending = null;
    if (p) release(p.key);
  }
  function fail(reason: ShortcutState) {
    cancel();
    state = reason;
    changed();
  }
  function commit(key: Shortcut, save: boolean) {
    clearTimeout(timer);
    pending = null;
    const old = current;
    current = key;
    state = "ready";
    if (old !== key) release(old);
    changed(save ? QuickShortcutId.options.find((id) => keyById[id] === key) : undefined);
  }
  function choose(key: Shortcut, save = true) {
    if (!enabled || !permitted.includes(key)) return;
    cancel();
    if (key === current || key === "Off") {
      commit(key, save);
      return;
    }
    let registered = false;
    try {
      registered = hotkeys.register(key, () => {
        if (enabled && current === key) toggle();
      });
    } catch {
      /* No shortcut service is available. */
    }
    if (!registered) {
      fail("in_use");
      return;
    }
    pending = { key, save };
    if (platform === "linux" && (portal || !hotkeys.isRegistered(key))) {
      timer = setTimeout(() => {
        if (!pending) return;
        if (!portal && hotkeys.isRegistered(key)) commit(key, save);
        else fail("unavailable");
      }, 5000);
      return;
    }
    commit(key, save);
  }
  function resolved(result: unknown) {
    const event = z.object({ accelerator: z.string(), bound: z.boolean() }).safeParse(result);
    if (!event.success || !pending || pending.key !== event.data.accelerator) return;
    if (event.data.bound) commit(pending.key, pending.save);
    else fail("in_use");
  }
  function dispose() {
    enabled = false;
    cancel();
    release(current);
    current = "Off";
    state = "ready";
  }
  function start(onboarded: boolean, stored?: QuickShortcutId) {
    if (!onboarded) {
      dispose();
      return;
    }
    enabled = true;
    const saved = stored ? keyById[stored] : null;
    choose(saved && permitted.includes(saved) ? saved : defaultQuickShortcut(platform), false);
  }
  return { start, choose, resolved, current: () => current, state: () => state, dispose };
}
