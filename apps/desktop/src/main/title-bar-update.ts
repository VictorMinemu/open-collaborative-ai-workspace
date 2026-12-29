// ADR-0162: the app update in the main window's title bar. The page gets a finished view (fixed sentences, a version,
// a percentage, a time and at most two actions) and sends back one action; it decides nothing and never sees an
// address. Pure and without Electron imports.

import type { TitleBarUpdate, TitleBarUpdateAction } from "../shared/ipc";
import { type AppUpdateView, canMove, RELEASE_TAG_URL, waitingLabel } from "./app-update";

const LATEST_RELEASE_URL = RELEASE_TAG_URL.replace("tag/v", "latest");

const DOWNLOAD = { action: "openRelease", label: "Download" } as const;

/** Why the person has to install it by hand. */
function byHand(view: AppUpdateView): string {
  switch (view.fallback) {
    case "deb":
      return "Download the new .deb and install it. The AppImage updates itself.";
    case "dmg":
      return "Tandem cannot update itself from the disk image.";
    case "translocated":
    case "unwritable_outside_applications":
      return "Tandem cannot update itself from this folder.";
    case "unwritable":
      return "Tandem may not write to this folder. Download the new version and install it.";
    default:
      return "Download the new version and install it.";
  }
}

function requiredDetail(view: AppUpdateView): string {
  const s = view.schedule;
  const what = `v${view.version} is a required update.`;
  if (!s) return what;
  if (s.kind !== "waiting") return `${what} Tandem restarts once no session is running.`;
  if (s.waitingFor === "unsent") return `${what} Tandem restarts when there is no text you have not sent.`;
  if (s.waitingFor === "runtime_update") return `${what} Tandem restarts after a runtime update finishes.`;
  if (s.running > 1) return `${what} Tandem restarts when ${s.running} sessions finish.`;
  return `${what} Tandem restarts when ${s.running === 1 ? "1 session finishes" : "the sessions finish"}.`;
}

/** Null while there is nothing to do: up to date, or checking on its own. */
export function titleBarUpdate(view: AppUpdateView): TitleBarUpdate | null {
  const { phase, version, problem, schedule } = view;
  const resting = phase === "idle" || phase === "available" || phase === "ready" || phase === "fallback";
  // A required update that will be tried again by itself keeps its countdown and "Later" with the reason, below.
  if (problem && resting && !(view.required && schedule))
    return {
      tone: "problem",
      label: phase === "ready" ? "Update not installed" : "Update failed",
      detail: problem.sentence,
      choose: true,
      primary: { action: phase === "ready" ? "restart" : "check", label: "Try again" },
      secondary: DOWNLOAD,
    };
  const news = view.required
    ? ({ tone: "attention", label: "Required update" } as const)
    : ({ tone: "info", label: "Update available" } as const);
  switch (phase) {
    case "checking":
      return view.clicked ? { tone: "progress", label: "Checking…", detail: "Checking for updates…" } : null;
    case "available":
      return {
        ...news,
        detail: view.required ? requiredDetail(view) : `v${version} is out.`,
        primary: { action: "check", label: `Download v${version}` },
      };
    case "downloading":
      return {
        tone: "progress",
        label: "Downloading update",
        detail: `Downloading v${version}… ${view.percent ?? 0}%`,
        percent: view.percent ?? 0,
      };
    case "ready":
      if (!view.required)
        return {
          tone: "info",
          label: "Restart to update",
          detail: `v${version} is ready. Tandem restarts once no session is running.`,
          primary: { action: "restart", label: "Restart" },
        };
      return {
        ...(problem ? ({ tone: "problem", label: "Update not installed", choose: true } as const) : news),
        detail: problem ? `${problem.sentence} ${requiredDetail(view)}` : requiredDetail(view),
        ...(schedule && schedule.kind !== "waiting" ? { restartAt: schedule.at } : {}),
        primary: { action: "restart", label: problem ? "Try again" : "Restart now" },
        ...(schedule && schedule.kind !== "postponed" && schedule.canPostpone
          ? { secondary: { action: "postpone", label: "Later" } }
          : problem
            ? { secondary: DOWNLOAD }
            : {}),
      };
    case "waiting":
      return {
        tone: "progress",
        label: waitingLabel(view),
        detail: "Tandem restarts after that. New prompts wait until then.",
        secondary: { action: "cancelWait", label: "Cancel" },
      };
    case "restarting":
      return { tone: "progress", label: "Restarting…", detail: "Tandem opens again by itself." };
    case "fallback": {
      const detail = `v${version} is out. ${byHand(view)}`;
      return canMove(view)
        ? {
            ...news,
            detail,
            choose: true,
            primary: { action: "moveToApplications", label: "Move to Applications" },
            secondary: DOWNLOAD,
          }
        : { ...news, detail, primary: DOWNLOAD };
    }
    default:
      return null;
  }
}

/** The main process runs an action only while the title bar offers it (as `offeredAction` does for the menus). */
export function offeredTitleBarAction(view: AppUpdateView, action: TitleBarUpdateAction): boolean {
  const shown = titleBarUpdate(view);
  return shown?.primary?.action === action || shown?.secondary?.action === action;
}

/** The page "Download" opens: chosen here, never by the page that asked. */
export function releasePage(view: AppUpdateView): string {
  const version = view.version ?? view.problem?.version;
  return view.url ?? (version ? `${RELEASE_TAG_URL}${version}` : LATEST_RELEASE_URL);
}
