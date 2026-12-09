import {
  checkCloneUrlShape,
  folderSlug,
  folderSlugBase,
  type WorkProjectCreationRequest,
  type WorkProjectCreationTarget,
} from "@ocw/contracts";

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

// ---------------------------------------------------------------- Where (D-05, U-9)

export type WhereRow = {
  deviceId: string;
  /** The device name for a server, "My computer" for the viewer's own desktop device. */
  label: string;
  caption: string;
  kind: "server" | "mine";
  /** The device's own name ("Ana's MacBook"), for messages. */
  deviceName: string;
  disabled: boolean;
};

export const MY_COMPUTER = "My computer";

/**
 * The Where list: online servers by name, then the viewer's own desktop device (disabled while offline). An offline
 * server is never offered (D-05 "each online device") and another member's desktop device never is (U-9).
 */
export function whereRows(targets: readonly WorkProjectCreationTarget[]): WhereRow[] {
  const servers = targets
    .filter((t) => t.hostKind === "service" && t.online)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
    .map<WhereRow>((t) => ({
      deviceId: t.deviceId,
      label: t.name,
      caption: "Server · Online",
      kind: "server",
      deviceName: t.name,
      disabled: false,
    }));
  const mine = targets
    .filter((t) => t.hostKind === "desktop" && t.mine)
    .map<WhereRow>((t) => ({
      deviceId: t.deviceId,
      label: MY_COMPUTER,
      caption: t.online ? `${t.name} · Online` : "Offline · open the desktop app",
      kind: "mine",
      deviceName: t.name,
      disabled: !t.online,
    }));
  return [...servers, ...mine];
}

/** The device Where opens on: the remembered one when listed and enabled, else the first server, else My computer. */
export function defaultWhere(
  targets: readonly WorkProjectCreationTarget[],
  stored: string | null | undefined,
): string | null {
  const rows = whereRows(targets).filter((r) => !r.disabled);
  return (rows.find((r) => r.deviceId === stored) ?? rows[0])?.deviceId ?? null;
}

// ---------------------------------------------------------------- Name and preview (R5)

export const NAME_MISSING = "Enter a name";
export const NAME_NO_SLUG = "Use at least one letter or number.";

/** Why a typed name can't be used: empty, or nothing a folder name can keep (only symbols or emoji). */
export function nameFieldError(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return NAME_MISSING;
  if (folderSlugBase(trimmed) === "") return NAME_NO_SLUG;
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
};

/** One piece of the preview line: `strong` = a name (foreground, 600), `muted` = the placeholder ellipsis. */
export type PreviewPart = { text: string; strong?: boolean; muted?: boolean };

/**
 * "Creates «{team} / {slug}» on {where}" (D-05), or "Copies {owner/repo} into «…» on {where}" with a Git URL. The slug is
 * `folderSlug`, the function the device runs, so the preview equals the folder's base name; an empty name shows "…".
 */
export function previewParts(input: PreviewInput): PreviewPart[] {
  const name = input.name.trim();
  const where = input.mine ? "your computer" : input.where;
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

export type CloneUrlFieldError = { kind: "https" | "host" | "credentials" | "invalid"; text: string };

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
  parentId: string;
  deviceId: string;
  gitOpen: boolean;
  url: string;
  hosts: readonly string[];
}): WorkProjectCreationRequest {
  const clone = input.gitOpen ? validCloneUrl(input.url, input.hosts) : null;
  const name = input.name.trim() || clone?.repoName || "";
  return {
    name,
    parentId: input.parentId,
    deviceId: input.deviceId,
    source: clone ? { kind: "clone", url: clone.url } : { kind: "empty" },
  };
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
): (created: { unitId: string; folderId: string; name: string }) => void {
  return (created) => onProjectCreated?.(created.folderId);
}
