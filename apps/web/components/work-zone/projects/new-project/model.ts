import {
  checkCloneUrlShape,
  folderSlug,
  folderSlugBase,
  projectNameAnnounceable,
  WORK_PROJECT_LIMITS,
  type WorkProjectCreation,
  WorkProjectCreationError,
  type WorkProjectCreationRequest,
  type WorkProjectCreationTarget,
} from "@ocw/contracts";
import { isApiError } from "@/lib/api";

/**
 * The New project dialog's pure rules (07.22 D-04…D-07, UI-SPEC § 2.3). The browser only arranges what the API returns
 * (`GET /work-projects/parents`, `GET /work-projects/creation-targets`); the API and the device decide every creation
 * again.
 */

// ---------------------------------------------------------------- Team (R7)

/**
 * The viewer's own team: the deepest parent where one of their memberships lies (`viewerIsMember`), else the first
 * parent the API listed, else null.
 */
export function ownTeam<P extends { viewerIsMember?: boolean | undefined; trail?: readonly string[] }>(
  parents: readonly P[],
): P | null {
  const depth = (p: P) => p.trail?.length ?? 0;
  let best: P | null = null;
  for (const p of parents) {
    if (p.viewerIsMember === true && (best === null || depth(p) > depth(best))) best = p;
  }
  return best ?? parents[0] ?? null;
}

// ---------------------------------------------------------------- Personal (ADR-0106)

/** The Team picker's value for a personal project: no team, on one of the viewer's own devices, only they see it. */
export const PERSONAL_PARENT = "personal";
export const PERSONAL_LABEL = "Personal";

/**
 * What the dialog creates in: the person's choice (a unit or Personal), else `defaultParentId` when listed (they opened
 * it from that team). Otherwise Personal when one of their own devices can create now, so nothing is shared with a team
 * by accident (ADR-0132); without one, their own team, else the first unit.
 */
export function chosenTeam<
  P extends { id: string; viewerIsMember?: boolean | undefined; trail?: readonly string[] },
>(
  parents: readonly P[],
  parentId: string | null,
  defaultParentId?: string,
  opts: { ownReady?: boolean } = {},
): P | typeof PERSONAL_PARENT {
  if (parentId === PERSONAL_PARENT) return PERSONAL_PARENT;
  const explicit = parents.find((p) => p.id === parentId) ?? parents.find((p) => p.id === defaultParentId);
  if (explicit) return explicit;
  if (opts.ownReady) return PERSONAL_PARENT;
  if (parents.some((p) => p.viewerIsMember === true)) return ownTeam(parents) ?? PERSONAL_PARENT;
  return parents[0] ?? PERSONAL_PARENT;
}

/** One of the viewer's own devices can create a project now. */
export const ownDeviceReady = (targets: readonly WorkProjectCreationTarget[]) =>
  targets.some((t) => t.mine && t.online && t.ready !== false && !t.reason);

// ---------------------------------------------------------------- Where (D-05, U-9, ADR-0106)

export type WhereRow = {
  deviceId: string;
  /** The device's name. */
  label: string;
  caption: string;
  /** `server`: a server someone shared with the viewer; `mine`: one of the viewer's own devices. */
  kind: "server" | "mine";
  hostKind: "desktop" | "service";
  /** The device's own name ("Ana's MacBook"), for messages. */
  deviceName: string;
  disabled: boolean;
};

type TargetReason = NonNullable<WorkProjectCreationTarget["reason"]>;

/** Why one of the viewer's own devices can't create a project now: one plain line (never a path or a version). */
export function notReadyCaption(reason: TargetReason, hostKind: "desktop" | "service"): string {
  switch (reason) {
    case "offline":
      return hostKind === "desktop" ? "Offline · open the desktop app on it" : "Offline";
    case "no_root":
      return "No projects folder · set one up on it";
    case "off":
      return "Creating projects is turned off on it";
    case "too_old":
      return "Needs an update to create projects";
  }
}

/** A target's reason, also for a list from an API that predates `ready` (online = ready, as it listed only those). */
const reasonOf = (t: WorkProjectCreationTarget): TargetReason | null =>
  t.reason ?? (t.ready === false || !t.online ? "offline" : null);

const byName = (a: WorkProjectCreationTarget, b: WorkProjectCreationTarget) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/**
 * The Where list: servers shared with the viewer that can create now (team projects only), then every device of the
 * viewer's own by name, each with whether it can create now and, when not, why (disabled). Another member's desktop
 * never appears (U-9); a personal project lists only the viewer's own devices (ADR-0106). In the desktop app the computer
 * it runs on comes first among them and says so: names alone don't tell two computers apart.
 */
export function whereRows(
  targets: readonly WorkProjectCreationTarget[],
  opts: { personal?: boolean; thisDeviceId?: string | null } = {},
): WhereRow[] {
  const servers = opts.personal
    ? []
    : targets
        .filter((t) => t.hostKind === "service" && !t.mine && reasonOf(t) === null)
        .sort(byName)
        .map<WhereRow>((t) => ({
          deviceId: t.deviceId,
          label: t.name,
          caption: "Server · Online",
          kind: "server",
          hostKind: "service",
          deviceName: t.name,
          disabled: false,
        }));
  const isThis = (t: WorkProjectCreationTarget) => t.deviceId === opts.thisDeviceId;
  const mine = targets
    .filter((t) => t.mine)
    .sort((a, b) => Number(isThis(b)) - Number(isThis(a)) || byName(a, b))
    .map<WhereRow>((t) => {
      const reason = reasonOf(t);
      return {
        deviceId: t.deviceId,
        label: t.name,
        caption: isThis(t)
          ? `This computer · ${reason === null ? "Online" : reason === "offline" ? "Not connected" : notReadyCaption(reason, t.hostKind)}`
          : reason === null
            ? `${t.hostKind === "service" ? "Your server" : "Your computer"} · Online`
            : notReadyCaption(reason, t.hostKind),
        kind: "mine",
        hostKind: t.hostKind,
        deviceName: t.name,
        disabled: reason !== null,
      };
    });
  return [...servers, ...mine];
}

/**
 * The device Where opens on: for a personal project in the desktop app, the computer the person is at; else the
 * remembered one when listed and enabled, else the first enabled row.
 */
export function defaultWhere(
  targets: readonly WorkProjectCreationTarget[],
  stored: string | null | undefined,
  opts: { personal?: boolean; thisDeviceId?: string | null } = {},
): string | null {
  const rows = whereRows(targets, opts).filter((r) => !r.disabled);
  const here = opts.personal ? rows.find((r) => r.deviceId === opts.thisDeviceId) : undefined;
  return (here ?? rows.find((r) => r.deviceId === stored) ?? rows[0])?.deviceId ?? null;
}

// ---------------------------------------------------------------- Name and preview (R5)

export const NAME_MISSING = "Enter a name";
export const NAME_NO_SLUG = "Use at least one letter or number.";
export const NAME_LIKE_PATH = "Use a name without / or \\, and not starting with ~.";

/** Why a typed name can't be used: empty, or nothing a folder name can keep (only symbols or emoji). */
export function nameFieldError(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return NAME_MISSING;
  if (folderSlugBase(trimmed) === "") return NAME_NO_SLUG;
  if (!projectNameAnnounceable(trimmed)) return NAME_LIKE_PATH;
  return null;
}

export type PreviewInput = {
  team: string;
  name: string;
  /** The device's name. */
  where: string;
  /** The viewer's own computer: reads "your computer". */
  mine?: boolean | undefined;
  /** A valid Git URL's `owner/repo`: the line reads "Copies …". */
  repo?: string | undefined;
  /** ADR-0128: the name of the chosen folder that already exists: the line reads "Uses …". */
  existing?: string | undefined;
};

/** One piece of the preview line: `strong` = a name (foreground, 600), `muted` = the placeholder ellipsis. */
export type PreviewPart = { text: string; strong?: boolean; muted?: boolean };

/**
 * "Creates «{team} / {slug}» on {where}" (D-05), "Copies {owner/repo} into «…» on {where}" with a Git URL, or "Uses
 * «{folder}» on {where}" with a folder that already exists (ADR-0128). The slug is
 * `folderSlug`, the function the device runs, so the preview equals the folder's base name; an empty name shows "…".
 */
export function previewParts(input: PreviewInput): PreviewPart[] {
  const name = input.name.trim();
  const where = input.mine ? "your computer" : input.where;
  if (input.existing !== undefined) {
    return [
      { text: "Uses «" },
      { text: input.existing, strong: true },
      { text: "» on " },
      { text: where, strong: !input.mine },
      { text: ". Its files stay as they are." },
    ];
  }
  const lead: PreviewPart[] = input.repo
    ? [{ text: "Copies " }, { text: input.repo, strong: true }, { text: " into «" }]
    : [{ text: "Creates «" }];
  return [
    ...lead,
    { text: `${input.team} / `, strong: true },
    name ? { text: folderSlug(name), strong: true } : { text: "…", muted: true },
    { text: "» on " },
    { text: where, strong: !input.mine },
  ];
}

export function previewLine(input: PreviewInput): string {
  return previewParts(input)
    .map((p) => p.text)
    .join("");
}

// ---------------------------------------------------------------- Git URL (D-06)

/** "Public repositories from a, b, c or d." (four or fewer) or "… from a, b, c and {n} more allowed sites." */
export function gitHostsHint(hosts: readonly string[]): string {
  if (hosts.length > 4) {
    return `Public repositories from ${hosts.slice(0, 3).join(", ")} and ${hosts.length - 3} more allowed sites.`;
  }
  const list =
    hosts.length <= 1 ? (hosts[0] ?? "") : `${hosts.slice(0, -1).join(", ")} or ${hosts[hosts.length - 1]}`;
  return `Public repositories from ${list}.`;
}

/**
 * An organization site entry against a URL's host: the exact name, or `*.example.com` for its subdomains (never the
 * apex). Only port 443 is ever copied from (the API's rule). A hint for the person only: the API decides with
 * `@ocw/egress-policy` and the device again.
 */
export function hostAllowed(host: string, port: number, hosts: readonly string[]): boolean {
  if (port !== 443) return false;
  const h = host.toLowerCase();
  return hosts.some((entry) => {
    const e = entry.trim().toLowerCase();
    if (e.startsWith("*.")) {
      const suffix = e.slice(1);
      return h.endsWith(suffix) && h.length > suffix.length;
    }
    return e === h;
  });
}

/**
 * A Git URL error under the field. `host` is the browser's own check (admins get "Edit the list"); `server_host` is the
 * API's refusal of the site (admins get "Add it in Settings › Work Zone policy.", UI-SPEC § 2.5).
 */
export type CloneUrlFieldError = {
  kind: "https" | "host" | "server_host" | "credentials" | "invalid";
  text: string;
};

export const CLONE_HTTPS_ONLY = "Use an address that starts with https://";
export const CLONE_CREDENTIALS =
  "Remove the sign-in details from the address. Only public repositories can be copied.";
export const CLONE_INVALID = "Enter the address of a repository, like https://github.com/acme/site";
export const cloneHostRefused = (host: string) =>
  `${host} isn't on your organization's list of allowed sites.`;

/**
 * The client check of a Git URL (UI-SPEC § 2.3), on blur and on submit, with the shared `checkCloneUrlShape`: https
 * only, no sign-in details or query, a site on the organization's list. Null = nothing to say (an empty field too).
 */
export function cloneUrlFieldError(raw: string, hosts: readonly string[]): CloneUrlFieldError | null {
  const url = raw.trim();
  if (!url) return null;
  const shape = checkCloneUrlShape(url);
  if (!shape.ok) {
    if (shape.reason === "credentials_in_url" || shape.reason === "query_not_allowed") {
      return { kind: "credentials", text: CLONE_CREDENTIALS };
    }
    if (shape.reason === "https_only" || !/^https:\/\//i.test(url))
      return { kind: "https", text: CLONE_HTTPS_ONLY };
    return { kind: "invalid", text: CLONE_INVALID };
  }
  if (!hostAllowed(shape.host, shape.port, hosts)) {
    const shown = shape.port === 443 ? shape.host : `${shape.host}:${shape.port}`;
    return { kind: "host", text: cloneHostRefused(shown) };
  }
  return null;
}

/** A Git URL the client accepts: its `owner/repo` and repository name, else null. */
export function validCloneUrl(
  raw: string,
  hosts: readonly string[],
): { url: string; ownerRepo: string; repoName: string } | null {
  const url = raw.trim();
  if (!url || cloneUrlFieldError(url, hosts) !== null) return null;
  const shape = checkCloneUrlShape(url);
  return shape.ok ? { url, ownerRepo: shape.ownerRepo, repoName: shape.repoName } : null;
}

/** On the URL's blur: an empty Name becomes the repository name; a name the person typed is never overwritten. */
export function nameAfterUrlBlur(
  name: string,
  nameTyped: boolean,
  raw: string,
  hosts: readonly string[],
): string {
  if (nameTyped || name.trim() !== "") return name;
  return validCloneUrl(raw, hosts)?.repoName ?? name;
}

// ---------------------------------------------------------------- the request (D-07)

/**
 * The one creation request: the trimmed name (or the repository's name while the Name is still empty), the team, the
 * device and the source. The open disclosure with a valid URL copies from Git; a closed one never sends a URL.
 */
export function buildCreationRequest(input: {
  name: string;
  /** Null = a personal project (ADR-0106). */
  parentId: string | null;
  deviceId: string;
  gitOpen: boolean;
  url: string;
  hosts: readonly string[];
  /** ADR-0128: the device's reference to the chosen folder; with it no Git URL is ever sent. */
  folder?: string | undefined;
}): WorkProjectCreationRequest {
  const clone = input.gitOpen && !input.folder ? validCloneUrl(input.url, input.hosts) : null;
  const name = input.name.trim() || clone?.repoName || "";
  return {
    name,
    parentId: input.parentId,
    deviceId: input.deviceId,
    source: input.folder
      ? { kind: "folder", folder: input.folder }
      : clone
        ? { kind: "clone", url: clone.url }
        : { kind: "empty" },
  };
}

// ---------------------------------------------------------------- a folder that already exists (ADR-0128)

/** The folder the person chose on their own computer: the device's reference to it and its own name, never a path. */
export type ChosenFolder = { id: string; name: string };

export const FOLDER_MISSING = "Choose a folder";

/** The chosen device can offer its folders (`yes`), needs an update first (`update`), or isn't the viewer's (`no`). */
export function deviceFolders(
  targets: readonly WorkProjectCreationTarget[],
  deviceId: string | null | undefined,
): "yes" | "update" | "no" {
  const t = targets.find((d) => d.deviceId === deviceId);
  if (!t?.mine) return "no";
  return t.folders ? "yes" : "update";
}

export const foldersUpdateHint = (device: string) =>
  `Update Tandem on ${device} to choose a folder that already exists there.`;

/** Choosing a folder names the project after it, unless the person typed a name. */
export function nameAfterFolder(name: string, nameTyped: boolean, folder: string): string {
  return nameTyped && name.trim() !== "" ? name : folder.trim().slice(0, WORK_PROJECT_LIMITS.nameMax);
}

/** Why the desktop's own folder picker gave no folder: null = say nothing (cancelled, or another computer). */
export function pickedFolderError(
  reason: "other_device" | "canceled" | "refused" | "in_use" | "failed",
  device: string,
): string | null {
  switch (reason) {
    case "other_device":
    case "canceled":
      return null;
    case "refused":
      return FOLDER_REFUSED;
    case "in_use":
      return folderInUse(device);
    case "failed":
      return "Couldn't use that folder. Try again.";
  }
}

const FOLDER_REFUSED = "That folder can't be a project. Choose another one.";
const folderInUse = (device: string) =>
  `That folder is already a project on ${device}. Open it or remove it in Projects, or choose another one.`;

/** The sentence of a folder list that didn't load (never the server's own words). */
export function folderListError(err: unknown, device: string): string {
  switch (isApiError(err) ? err.code : null) {
    case "device_timeout":
      return `${device} didn't answer. It may be asking for permission on its screen.`;
    case "folder_denied":
      return `${device} doesn't let Tandem read this folder. Allow it in its privacy settings, or choose another one.`;
    case "folder_unavailable":
      return "This folder isn't there anymore.";
    case "device_offline":
      return `${device} went offline. Try again when it's back.`;
    case "device_not_accepting":
      return `Creating projects is turned off on ${device}.`;
    case "folder_unsupported":
      return foldersUpdateHint(device);
    default:
      return "Couldn't load the folders. Try again.";
  }
}

// ---------------------------------------------------------------- remembered device

export type NewProjectPrefs = { deviceId?: string };

const PREFS_KEY = "ocw.workZone.newProject";
const MAX_ID = 64;

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The device last used in this dialog, in this browser only (a convenience, never trusted: Where re-checks it). */
export function readNewProjectPrefs(storage: Storage | null = browserStorage()): NewProjectPrefs {
  try {
    const raw = storage?.getItem(PREFS_KEY);
    if (!raw) return {};
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
    const deviceId = (v as Record<string, unknown>).deviceId;
    return typeof deviceId === "string" && deviceId.length > 0 && deviceId.length <= MAX_ID
      ? { deviceId }
      : {};
  } catch {
    return {};
  }
}

export function writeNewProjectPrefs(
  prefs: NewProjectPrefs,
  storage: Storage | null = browserStorage(),
): void {
  try {
    storage?.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage full or blocked: the dialog opens on its default next time.
  }
}

// ---------------------------------------------------------------- back to New session (UI-SPEC § 2.6)

/** The dialog's `onCreated` for New session: hands the new folder to `onProjectCreated` (plan 16), which chooses it. */
export function folderCallback(
  onProjectCreated: ((folderId: string) => void) | undefined,
): (created: { unitId: string | null; folderId: string; name: string }) => void {
  return (created) => onProjectCreated?.(created.folderId);
}

// ---------------------------------------------------------------- Git on the chosen device

/** The chosen device can copy from Git (`projectCreate.clone`: a git with the clone fixes, 07.22-CLONE-GIT-VERSION). */
export function deviceCanClone(
  targets: readonly WorkProjectCreationTarget[],
  deviceId: string | null | undefined,
): boolean {
  return deviceId != null && targets.some((t) => t.deviceId === deviceId && t.clone);
}

/** In place of "Start from a Git URL" when the chosen computer can't copy (never a path or a version). */
export const cloneUnsupportedHint = (device: string) =>
  `${device} can't start from a Git URL until its Git is updated.`;

// ---------------------------------------------------------------- progress (UI-SPEC § 2.4, R9)

/** `saving` until the API answered 202; then the creation's own phase. */
/** `adding`: a folder that already exists (ADR-0128). */
export type ProgressPhase = "saving" | "creating" | "cloning" | "adding";

export type ProgressInput = {
  phase: ProgressPhase;
  /** The device's name, or "your computer". */
  where?: string | undefined;
  /** The Git site being copied from. */
  host?: string | null | undefined;
  /** Time since Create was pressed. */
  elapsedMs?: number | undefined;
};

/** The timer shows once a copy runs longer than this. */
export const PROGRESS_TIMER_AFTER_MS = 10_000;

/** "0:12", "1:15": whole elapsed seconds as m:ss. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The step without the timer. */
export function progressStep(input: ProgressInput): string {
  switch (input.phase) {
    case "saving":
      return "Saving the project…";
    case "creating":
      return `Creating the folder on ${input.where ?? "the computer"}…`;
    case "adding":
      return `Adding the folder on ${input.where ?? "the computer"}…`;
    case "cloning":
      return `Copying from ${input.host ?? "the site"}…`;
  }
}

/** The elapsed m:ss of a copy past 10 s, else null. */
export function progressTimer(input: ProgressInput): string | null {
  return input.phase === "cloning" && (input.elapsedMs ?? 0) > PROGRESS_TIMER_AFTER_MS
    ? formatElapsed(input.elapsedMs ?? 0)
    : null;
}

/** The live line: "Saving the project…", "Creating the folder on {where}…", "Copying from {host}… 0:12". */
export function progressLine(input: ProgressInput): string {
  const timer = progressTimer(input);
  return timer ? `${progressStep(input)} ${timer}` : progressStep(input);
}

// ---------------------------------------------------------------- errors (UI-SPEC § 2.5, T-07.22-32-01)

export const CREATION_FAILED = "Couldn't create the project. Try again.";

export type CreationErrorContext = {
  /** The chosen device's name. */
  device: string;
  team: string;
  /** The project's name as sent. */
  name: string;
  /** The Git site, for a copy. */
  host: string | null;
  canManageWorkZone?: boolean | undefined;
};

/**
 * The fixed sentence of each creation error code (never the server's own words, a path or the URL). Exhaustive: a new
 * code in `WorkProjectCreationError` fails the typecheck here until it has its own sentence.
 */
export function creationErrorText(code: WorkProjectCreationError | null, ctx: CreationErrorContext): string {
  if (code === null) return CREATION_FAILED;
  const { device, team, name } = ctx;
  const host = ctx.host ?? "the site";
  switch (code) {
    case "not_allowed":
    case "no_longer_allowed":
      return `You can't create projects in ${team} anymore. Choose another team.`;
    case "name_taken":
      return `${team} already has a project called ${name}. Choose another name.`;
    case "device_not_usable":
      return `You can't create projects on ${device} anymore. Choose another computer.`;
    case "device_offline":
      return `${device} went offline. Choose another computer or try again in a moment.`;
    case "device_not_accepting":
    case "root_unavailable":
      return `${device} doesn't accept new projects anymore. Choose another computer.`;
    case "clone_unsupported":
    case "git_too_old":
      return `${device} can't copy from a Git URL until its Git is updated. Start with an empty project or choose another computer.`;
    case "git_missing":
      return `${device} needs Git installed before it can create projects. Choose another computer.`;
    case "clone_url_invalid":
      return CLONE_INVALID;
    case "clone_host_not_allowed":
      return ctx.canManageWorkZone
        ? cloneHostRefused(host)
        : `${cloneHostRefused(host)} Ask an admin to add it.`;
    case "clone_address_refused":
      return "This address can't be reached from your organization's computers. Use a public repository.";
    case "clone_refused":
    case "clone_redirect":
    case "clone_auth_required":
    case "clone_not_found":
    case "clone_failed":
      return `Couldn't copy from ${host}. Check the address and that the repository is public.`;
    case "clone_too_large":
    case "clone_timeout":
      return "The repository is too large or took too long to copy. Try a smaller one.";
    case "too_many_pending":
      return "You already have several projects being created. Wait for one to finish, then try again.";
    case "team_folder_full":
      return `${device} already keeps as many projects for ${team} as it allows. Choose another computer.`;
    case "runtime_too_old":
      return `${device} needs an update before it can create projects. Choose another computer.`;
    case "undeliverable":
      return `Couldn't reach ${device}. Check that it's online, then try again.`;
    case "expired":
      return `${device} didn't answer in time. Try again in a moment.`;
    case "folder_unsupported":
      return foldersUpdateHint(device);
    case "folder_unavailable":
      return "That folder isn't there anymore. Choose it again.";
    case "folder_refused":
      return FOLDER_REFUSED;
    case "folder_in_use":
      return folderInUse(device);
    case "parent_invalid":
    case "create_failed":
    case "invalid":
      return CREATION_FAILED;
  }
}

export type CreationErrorPlace = "name" | "team" | "url" | "folder" | "form";

/** Where the sentence goes: under Name, Team, the Git URL or the chosen folder, else in the form's status line. */
export function creationErrorPlace(code: WorkProjectCreationError | null): CreationErrorPlace {
  switch (code) {
    case "name_taken":
      return "name";
    case "not_allowed":
    case "no_longer_allowed":
      return "team";
    case "clone_host_not_allowed":
    case "clone_address_refused":
    case "clone_url_invalid":
      return "url";
    case "folder_unavailable":
    case "folder_refused":
    case "folder_in_use":
      return "folder";
    default:
      return "form";
  }
}

/**
 * The code of a refused `POST /work-projects/creations`: the API's own code when it is one of the fixed ones, a resolver
 * denial (403) as `not_allowed`, any 429 as `too_many_pending`; anything else (validation, network) is null.
 */
export function creationErrorCode(err: unknown): WorkProjectCreationError | null {
  if (!isApiError(err)) return null;
  const parsed = WorkProjectCreationError.safeParse(err.code);
  if (parsed.success) return parsed.data;
  if (err.status === 403) return "not_allowed";
  if (err.status === 429) return "too_many_pending";
  return null;
}

/** The ids the focus goes to after an error (UI-SPEC Interaction: the first field with an error, else Create project). */
const FOCUS: Record<CreationErrorPlace, string> = {
  name: "project-name",
  team: "project-parent",
  url: "project-git-url",
  folder: "project-folder-choose",
  form: "new-project-submit",
};

export type CreationErrorPatch = {
  nameError?: string;
  teamError?: string;
  urlError?: CloneUrlFieldError;
  folderError?: string;
  formError?: string;
  /** The element id (or the submit's test id) to focus. */
  focus: string;
};

/** A failed creation as the form shows it: one sentence in one place. A URL error needs the field shown (`gitOpen`). */
export function creationErrorPatch(
  code: WorkProjectCreationError | null,
  ctx: CreationErrorContext,
  gitOpen: boolean,
): CreationErrorPatch {
  const text = creationErrorText(code, ctx);
  const place = creationErrorPlace(code);
  switch (place) {
    case "name":
      return { nameError: text, focus: FOCUS.name };
    case "team":
      return { teamError: text, focus: FOCUS.team };
    case "url":
      if (gitOpen) {
        return {
          urlError: { kind: code === "clone_host_not_allowed" ? "server_host" : "invalid", text },
          focus: FOCUS.url,
        };
      }
      return { formError: text, focus: FOCUS.form };
    case "folder":
      return { folderError: text, focus: FOCUS.folder };
    case "form":
      return { formError: text, focus: FOCUS.form };
  }
}

// ---------------------------------------------------------------- success (UI-SPEC § 2.6)

export type CreatedView = {
  /** Null for a personal project (ADR-0106): no project page, only its folder. */
  unitId: string | null;
  folderId: string;
  name: string;
  team: string;
  /** The folder's own name (the last segment of the root-relative folder), suffixed when the name was taken. */
  folder: string;
  /** The device's name, or "your computer". */
  where: string;
  suffixed: boolean;
  /** ADR-0128: a folder that already existed: `folder` is its own name. */
  existing: boolean;
};

/** A done creation as the success panel reads it; null for anything not done. */
export function createdView(
  creation: WorkProjectCreation,
  ctx: { team: string; device: string; mine: boolean; folder?: string | null | undefined },
): CreatedView | null {
  if (creation.state !== "done" || !creation.folderId || !creation.folder) return null;
  if (!creation.unitId && creation.parentId !== null) return null;
  return {
    unitId: creation.unitId,
    folderId: creation.folderId,
    name: creation.name,
    team: ctx.team,
    folder: ctx.folder ?? creation.folder.split("/").pop() ?? creation.folder,
    where: ctx.mine ? "your computer" : ctx.device,
    suffixed: creation.suffixed,
    existing: creation.sourceKind === "folder",
  };
}
