import {
  type AgentCardStatus,
  COMPUTER_COPY,
  type ComputerCardState,
  type ComputerCardView,
  type ComputerCopyKey,
  type ConnectLanguage,
  PRODUCT_NAME,
  type WorkProjectCreationError,
  type WorkProjectCreationTarget,
} from "@ocw/contracts";
import type { DesktopChooseFolderResult, DesktopStatus } from "@/lib/desktop";

/**
 * ADR-0185: what the computer card shows, from the API's view of it, the person's own computers and the app it is open
 * in. Pure: the API and the computer decide every step again.
 */

/** Where the desktop app is downloaded from: the canonical releases page (ADR-0046). */
export const APP_DOWNLOAD_URL =
  "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/latest";

export function computerText(
  language: ConnectLanguage,
  key: ComputerCopyKey,
  vars: { device?: string | null; folder?: string | null } = {},
): string {
  const values: Record<string, string> = {
    product: PRODUCT_NAME,
    device: vars.device ?? "",
    folder: vars.folder ?? "",
  };
  return COMPUTER_COPY[language][key].replace(/\{([a-z]+)\}/gu, (_, name: string) => values[name] ?? "");
}

const STATUS: Record<ComputerCardState, AgentCardStatus> = {
  connect: "pending",
  folder: "pending",
  adding: "running",
  done: "succeeded",
  declined: "cancelled",
  replaced: "cancelled",
};
export const computerCardPill = (state: ComputerCardState, language: ConnectLanguage) => ({
  status: STATUS[state],
  label: COMPUTER_COPY[language][`pill.${state}`],
});

export type ThisComputer =
  /** A browser or a phone. */
  | { app: false; phone: boolean }
  | { app: true; status: DesktopStatus | null; canPair: boolean; oneTap: boolean };

/** What this app can do about its own computer; null when there is nothing to do or it is not the app. */
export type Here = "pair" | "menu" | "stopped" | "starting" | null;
export function hereOf(here: ThisComputer): Here {
  if (!here.app || !here.status) return null;
  const { state, paired, pairAgain } = here.status;
  if (state === "paused") return "stopped";
  if (!paired || pairAgain || state === "needs_pairing") {
    if (!here.canPair) return null;
    return here.oneTap ? "pair" : "menu";
  }
  return state === "online" || state === "connecting" ? "starting" : "stopped";
}

export type ConnectScreen = {
  /** One of theirs is connected already: go on with it. */
  ready: { id: string; name: string } | null;
  here: Here;
  /** The computer to turn on, when it is not this one. */
  offline: string | null;
  /** Open the app on the computer that has the files. */
  elsewhere: "browser" | "phone" | null;
};
export function connectScreen(
  view: Pick<ComputerCardView, "deviceId" | "deviceName">,
  devices: readonly WorkProjectCreationTarget[],
  here: ThisComputer,
): ConnectScreen {
  const mine = devices.filter((d) => d.mine && (!view.deviceId || d.deviceId === view.deviceId));
  const online = mine.find((d) => d.online);
  if (online)
    return {
      ready: { id: online.deviceId, name: online.name },
      here: null,
      offline: null,
      elsewhere: null,
    };
  const thisId = here.app ? (here.status?.deviceId ?? null) : null;
  // They named another computer: what this one could do does not help, unless it is not linked at all.
  const own = hereOf(here);
  const useful = view.deviceId && thisId && thisId !== view.deviceId ? null : own;
  const known = view.deviceName ?? (mine.length === 1 ? (mine[0]?.name ?? null) : null);
  const offline = known && !(thisId && mine.some((d) => d.deviceId === thisId)) ? known : null;
  return {
    ready: null,
    here: useful,
    offline,
    elsewhere: here.app || offline ? null : here.phone ? "phone" : "browser",
  };
}

/** The computers a folder can come from, and the one shown first. */
export function folderDevices(
  devices: readonly WorkProjectCreationTarget[],
  view: Pick<ComputerCardView, "deviceId">,
  thisId: string | null,
): { options: WorkProjectCreationTarget[]; first: string | null } {
  const options = devices.filter((d) => d.mine).sort((a, b) => Number(b.online) - Number(a.online));
  const has = (id: string | null) => (id && options.some((d) => d.deviceId === id) ? id : null);
  return { options, first: has(view.deviceId) ?? has(thisId) ?? options[0]?.deviceId ?? null };
}

export type FolderBlock = "folder.offline" | "folder.update" | "folder.off" | null;
export function folderBlock(d: WorkProjectCreationTarget): FolderBlock {
  if (!d.online || d.reason === "offline") return "folder.offline";
  if (d.reason === "off") return "folder.off";
  return d.folders ? null : "folder.update";
}

const ERRORS: Partial<Record<WorkProjectCreationError, ComputerCopyKey>> = {
  folder_unavailable: "folder.gone",
  folder_refused: "folder.refused",
  folder_in_use: "folder.inUse",
  folder_unsupported: "folder.update",
  device_offline: "folder.offline",
  device_not_accepting: "folder.off",
};
export const creationErrorKey = (code: string | null | undefined): ComputerCopyKey =>
  ERRORS[code as WorkProjectCreationError] ?? "folder.failed";

type PickReason = Extract<DesktopChooseFolderResult, { ok: false }>["reason"];
/** What a native pick that chose nothing says; null = nothing to say. */
export function pickErrorKey(reason: PickReason): ComputerCopyKey | null {
  if (reason === "refused") return "folder.refused";
  if (reason === "in_use") return "folder.inUse";
  return reason === "failed" ? "folder.failed" : null;
}
