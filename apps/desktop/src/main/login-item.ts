// "Open at login" (macOS and Windows). The system holds the setting and the person may change it there at any time, so
// this file reads it, shows what it says and writes only on a press. `desktop.json` keeps what the system cannot tell:
// that the question was asked, and what was last seen, to notice a restart of the computer or an update that lost the
// login item. No Electron imports (unit-tested).
import { PRODUCT_NAME } from "@ocw/contracts";
import { z } from "zod";

/** Windows starts the app with this argument at login; macOS says it itself (`wasOpenedAtLogin`). */
export const AT_LOGIN_ARG = "--opened-at-login";
export const LOGIN_ITEM_CHECK_MS = 15_000;
/** Two starts of the computer closer than this read as one: the clock may move a little between runs. */
const SAME_BOOT_MS = 5 * 60_000;

export const LoginItemRecord = z.object({
  offered: z.boolean(),
  /** When the computer started, in the last run of the app. */
  bootedAt: z.number().int().nonnegative(),
  /** The app's version and the system's answer when it was last seen. */
  version: z.string().max(64),
  on: z.boolean(),
});
export type LoginItemRecord = z.infer<typeof LoginItemRecord>;

/** The parts of Electron's `LoginItemSettings` used here; each platform fills its own. */
interface LoginItemReading {
  openAtLogin: boolean;
  wasOpenedAtLogin?: boolean;
  /** macOS 13 and later. */
  status?: string;
  /** Windows: false when Task Manager or Settings has it turned off. */
  executableWillLaunchAtLogin?: boolean;
}
export interface LoginItemSystem {
  read(): LoginItemReading;
  write(on: boolean): void;
}

export type LoginItemPlace = "ready" | "move" | null;
export type LoginItemReason = "paired" | "restart" | "update";
/** `blocked`: the app asked for it and the person, or the system, has it turned off. */
type State = "on" | "off" | "blocked";

/**
 * Null where it cannot work: a development build would register Electron itself, and Linux has no such system API. On
 * a disk image or a translocated copy the path is gone at the next login, so the app has to be moved first.
 */
export function loginItemPlace(platform: string, packaged: boolean, exe: string): LoginItemPlace {
  if (!packaged) return null;
  if (platform === "win32") return "ready";
  if (platform !== "darwin") return null;
  return exe.startsWith("/Volumes/") || exe.includes("/AppTranslocation/") ? "move" : "ready";
}

export function openedAtLogin(platform: string, argv: readonly string[], system: LoginItemSystem): boolean {
  if (platform === "win32") return argv.includes(AT_LOGIN_ARG);
  if (platform !== "darwin") return false;
  try {
    return system.read().wasOpenedAtLogin === true;
  } catch {
    return false;
  }
}

export function loginItemQuestion(platform: string, reason: LoginItemReason) {
  const where = platform === "darwin" ? "menu bar" : "system tray";
  return {
    message:
      reason === "update"
        ? `${PRODUCT_NAME} no longer opens when you log in. Turn it on again?`
        : `Open ${PRODUCT_NAME} when you log in?`,
    detail: `After a restart, your Work Zone sessions can go on by themselves only while ${PRODUCT_NAME} is open on this computer. It starts in the ${where}, without a window. You can change this in the Runtime menu.`,
    yes: "Open at login",
    no: "Not now",
  };
}

export function createLoginItem(deps: {
  platform: string;
  place: () => LoginItemPlace;
  system: LoginItemSystem;
  version: string;
  bootedAt: number;
  record: () => LoginItemRecord | undefined;
  save: (next: LoginItemRecord) => Promise<void>;
  paired: () => boolean;
  /** The main window is in front and nothing else is asking. */
  ready: () => boolean;
  ask: (reason: LoginItemReason) => Promise<boolean>;
  /** The person asked for it and the system kept it off. */
  refused: () => void;
  changed: () => void;
}) {
  let shown: State = "off";
  let reason: LoginItemReason | null = null;
  let wasPaired = false;
  let asking = false;

  function read(): State {
    try {
      const now = deps.system.read();
      if (deps.platform === "darwin")
        return now.status === "requires-approval" ? "blocked" : now.openAtLogin ? "on" : "off";
      if (!now.openAtLogin) return "off";
      return now.executableWillLaunchAtLogin ? "on" : "blocked";
    } catch {
      return "off";
    }
  }
  function refresh() {
    const next = read();
    if (next === shown) return;
    shown = next;
    deps.changed();
  }
  /** False when the record could not be kept. */
  async function remember(offered: boolean): Promise<boolean> {
    const before = deps.record();
    const next = { offered, bootedAt: deps.bootedAt, version: deps.version, on: shown === "on" };
    const sameBoot = before && Math.abs(before.bootedAt - next.bootedAt) <= SAME_BOOT_MS;
    if (sameBoot && before.offered === offered && before.version === next.version && before.on === next.on)
      return true;
    try {
      await deps.save(next);
      return true;
    } catch {
      return false;
    }
  }
  const offered = () => deps.record()?.offered ?? false;

  async function set(on: boolean) {
    try {
      deps.system.write(on);
    } catch {
      // What the system says next is the answer.
    }
    refresh();
    if (on && shown !== "on") deps.refused();
    await remember(true);
  }

  return {
    /** Once at the app's start. It changes nothing in the system. */
    async start(atLogin: boolean) {
      wasPaired = deps.paired();
      if (deps.place() !== "ready") return;
      refresh();
      const last = deps.record();
      if (last && shown === "off") {
        if (last.on && last.version !== deps.version) reason = "update";
        else if (!last.offered && !atLogin && Math.abs(last.bootedAt - deps.bootedAt) > SAME_BOOT_MS)
          reason = "restart";
      }
      // An update's question that finds no window stays for the next start.
      if (reason !== "update") await remember(offered());
    },

    /** Reads the system again, and asks when there is something to ask and a window to ask it in. */
    async check() {
      if (deps.place() !== "ready" || asking) return;
      refresh();
      const paired = deps.paired();
      if (paired && !wasPaired && !offered()) reason ??= "paired";
      wasPaired = paired;
      if (reason && shown !== "off") reason = null;
      if (!reason) {
        await remember(offered());
        return;
      }
      if (!paired || !deps.ready()) return;
      asking = true;
      try {
        const asked = reason;
        reason = null;
        if ((await remember(true)) && (await deps.ask(asked))) await set(true);
      } finally {
        asking = false;
      }
    },

    async toggle() {
      if (deps.place() !== "ready") return;
      reason = null;
      await set(shown !== "on");
    },

    menu(): { label: string; checked: boolean; enabled: boolean } | null {
      const place = deps.place();
      if (!place) return null;
      return place === "move"
        ? {
            label: `Open at login (move ${PRODUCT_NAME} to Applications first)`,
            checked: false,
            enabled: false,
          }
        : { label: "Open at login", checked: shown === "on", enabled: true };
    },
  };
}
