import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { NamingRule } from "./work-session-tools";

/**
 * Work Zone team projects and session audiences (Phase 07.9, ADR-0030). A team project is an org unit of kind
 * `project`: its people (members ∪ members of its assigned teams), its default audience for new sessions and the
 * repositories linked to it. Who may see a session is decided only by the API resolver; these schemas carry ids,
 * display names and avatars, never a host path (AGENTS principle 7) and never anything else about a person.
 *
 * Imports only `common.ts` and the zod-only `work-session-tools.ts`: `work-session.ts` and `device.ts` import from
 * here, never the other way round.
 */

/**
 * Who can see a session (D-04): its owner only, everyone with access to its project, the project's chosen teams, or
 * chosen people with project access. On a personal repo "project" means everyone who can use the device.
 */
export const SessionVisibilityKind = z.enum(["owner", "project", "teams", "people"]);
export type SessionVisibilityKind = z.infer<typeof SessionVisibilityKind>;

/** The audience a team project gives new sessions (D-03): `project` (the switch on) or `owner` (off). */
export const ProjectDefaultVisibility = z.enum(["project", "owner"]);
export type ProjectDefaultVisibility = z.infer<typeof ProjectDefaultVisibility>;

/** Bounds every phase 07.9 schema takes its limits from. */
export const WORK_PROJECT_LIMITS = {
  /** A team project's name (an org unit name). */
  nameMax: 80,
  /** Teams in one session audience. */
  teamIdsMax: 50,
  /** People in one session audience (the owner is implied, never listed). */
  userIdsMax: 100,
  /** Rows a people search returns. */
  peopleSearchMax: 10,
  /** Avatars a draft audience preview returns. */
  previewPeople: 5,
  /** Avatars a project's access summary returns. */
  accessPeople: 5,
  /** Rows the "See all" viewer list returns (the rest is `more`). */
  viewersMax: 50,
  /** Names an audience change reports as removed (the rest is counted). */
  removedNamesMax: 3,
  /** A search query's length. */
  searchQueryMax: 100,
  /** 07.22 (R12): leads a project's page names. */
  leadsMax: 3,
  /** 07.22 (R1): Git sites in an organization's clone allowlist. */
  cloneHostsMax: 50,
} as const;

/** A person's display name as the UI shows it (never an e-mail). */
const PersonName = z.string().max(200);
/** An org unit's name (`UnitName` bounds; repeated here so this file imports only `common.ts`). */
const UnitName = z.string().min(1).max(WORK_PROJECT_LIMITS.nameMax);

/** A reference to a team project: what a session row or a repository needs to name it. */
export const TeamProjectRef = z.object({ id: Id, name: UnitName });
export type TeamProjectRef = z.infer<typeof TeamProjectRef>;

/** The team project a repository is linked to, with the default its new sessions take (R5). */
export const RepoTeamProject = TeamProjectRef.extend({ defaultVisibility: ProjectDefaultVisibility });
export type RepoTeamProject = z.infer<typeof RepoTeamProject>;

/** A person as the project and audience surfaces show them: id, display name and avatar, nothing else. */
export const WorkProjectPerson = z.object({
  userId: Id,
  name: PersonName,
  avatarUrl: z.string().max(2048).nullable(),
});
export type WorkProjectPerson = z.infer<typeof WorkProjectPerson>;

/** A lead of a team project, as its page names them (07.22, R12): id and display name only. */
export const WorkProjectLead = z.object({ userId: Id, displayName: PersonName });
export type WorkProjectLead = z.infer<typeof WorkProjectLead>;

/**
 * 07.22 (D-17, Pattern 7): a team project archived by a person with `work_project.manage` on it: hidden from the lists,
 * no new sessions and no new folders; its sessions stay readable. Who and when only.
 */
export const WorkProjectArchived = z.object({ at: IsoDateTime, byUserId: Id, byName: PersonName });
export type WorkProjectArchived = z.infer<typeof WorkProjectArchived>;

/** A repository's display name as its device announced it (never a path). */
const RepoName = z.string().max(200);
/** A device's display name. */
const DeviceName = z.string().max(200);
/** Ancestor unit names, root first ("Engineering › Web"). */
const Trail = z.array(UnitName);

// ---------------------------------------------------------------- team project API (Phase 07.9, D-01, D-10, D-13)

/** `?q=` of the people and team searches (`…/assignable-teams`, `…/visibility/people`, `…/audience/people`). */
export const WorkProjectSearchQuery = z.object({
  q: z.string().trim().max(WORK_PROJECT_LIMITS.searchQueryMax).optional(),
});
export type WorkProjectSearchQuery = z.infer<typeof WorkProjectSearchQuery>;

/** A unit assigned (or assignable) to a team project: teams and departments only, never a project (D-13). */
export const WorkProjectTeam = z.object({
  id: Id,
  name: UnitName,
  kind: z.enum(["team", "department"]),
  memberCount: z.number().int().nonnegative(),
});
export type WorkProjectTeam = z.infer<typeof WorkProjectTeam>;

/** A repository linked to a team project, on the device that registered it. */
export const WorkProjectRepo = z.object({
  /** The repository (`app.projects` row), never its host path. */
  projectId: Id,
  name: RepoName,
  deviceId: Id,
  deviceName: DeviceName,
  deviceOnline: z.boolean(),
  branch: z.string().max(255).nullable(),
  /** False once the device stopped announcing it. */
  available: z.boolean(),
});
export type WorkProjectRepo = z.infer<typeof WorkProjectRepo>;

/**
 * How the viewer belongs to a project in the index (Phase 07.10, D-02): `member` = a direct member of the project,
 * `team` = a member of a team or department assigned to it, `lead` = a lead of the project, `manager` = opens it as an
 * admin or manages it without belonging to it (a lead of its parent unit, D-14). A label for grouping only: the API
 * still decides every session per audience, so it never grants anything (C-01).
 */
export const WorkProjectMembership = z.enum(["member", "team", "lead", "manager"]);
export type WorkProjectMembership = z.infer<typeof WorkProjectMembership>;

/** A team or department a project sits under (a project's parent is never a project, D-13). */
export const WorkProjectUnitRef = z.object({ id: Id, name: UnitName, kind: z.enum(["team", "department"]) });
export type WorkProjectUnitRef = z.infer<typeof WorkProjectUnitRef>;

/**
 * A row of the Projects index: a team project the caller can open or manage (`work_project.manage`, e.g. a lead of its
 * parent unit, D-14), or every one, for an admin. Its sessions are still listed per session audience.
 *
 * Phase 07.10 (D-01, D-10, UI-SPEC R1): `parent` is the unit the project sits under, `top` the top-level unit of its
 * path (the sidebar's section), with `viewerIsMember` when one of the viewer's unit memberships lies under it, and
 * `membership` how the viewer belongs to the project. Only on rows the index already returns (C-01).
 */
export const WorkProjectSummary = z.object({
  id: Id,
  name: UnitName,
  trail: Trail,
  peopleCount: z.number().int().nonnegative(),
  repoCount: z.number().int().nonnegative(),
  parent: WorkProjectUnitRef,
  top: WorkProjectUnitRef.extend({ viewerIsMember: z.boolean() }),
  membership: WorkProjectMembership,
  /** 07.22 (D-17): set when the project is archived (only lists that ask for archived rows return one); absent = older API. */
  archived: WorkProjectArchived.nullable().optional(),
});
export type WorkProjectSummary = z.infer<typeof WorkProjectSummary>;

/** A repository the caller can use that is linked to no team project. */
export const PersonalRepo = z.object({
  projectId: Id,
  name: RepoName,
  deviceId: Id,
  deviceName: DeviceName,
  deviceOnline: z.boolean(),
  /** ADR-0106, ADR-0127: as on `Project`. Optional so older payloads parse. */
  personal: z.boolean().optional(),
  sharedBy: z.object({ userId: Id, name: z.string().nullable() }).optional(),
  sharedWith: z.number().int().nonnegative().optional(),
});
export type PersonalRepo = z.infer<typeof PersonalRepo>;

/**
 * `GET /api/v1/work-projects`. `viewerCan.create`: the caller may create a team project under some team or department
 * (07.22-14 parents rule, D-01/D-16: `work_project.create` decided by the resolver on each unit: direct memberships, the
 * subtree a lead leads, every unit for an admin; Work Zone off on a unit takes it out).
 */
export const WorkProjectIndex = z.object({
  teamProjects: z.array(WorkProjectSummary),
  /** ADR-0132: archived projects the caller may restore or delete (`work_project.manage`). Absent = an older API. */
  archivedProjects: z
    .array(z.object({ id: Id, name: UnitName, trail: Trail, archivedAt: z.iso.datetime() }))
    .optional(),
  personalRepos: z.array(PersonalRepo),
  viewerCan: z.object({ create: z.boolean() }),
});
export type WorkProjectIndex = z.infer<typeof WorkProjectIndex>;

/**
 * A unit a new team project may sit under: a team or department the caller manages (no top level, D-13). `topId` is
 * the top-level unit of its path (a department's is its own id), so the sidebar knows in which section the caller may
 * create (07.10, D-07, UI-SPEC R3).
 */
export const WorkProjectParent = z.object({
  id: Id,
  name: UnitName,
  kind: z.enum(["team", "department"]),
  trail: Trail,
  topId: Id,
  /**
   * 07.22 (R7): one of the viewer's unit memberships is this unit, so the New project dialog preselects the deepest such
   * parent ("own team"). A label for the UI only; absent = an older API.
   */
  viewerIsMember: z.boolean().optional(),
  /**
   * 07.22 (UI-SPEC U-4): the viewer holds `work_project.manage` on this unit (resolver-decided), which offers "Create
   * without a folder" (`POST /work-projects`). Absent = an older API (treat as false).
   */
  viewerCanManage: z.boolean().optional(),
});
export type WorkProjectParent = z.infer<typeof WorkProjectParent>;

/** `GET /api/v1/work-projects/parents`. */
export const WorkProjectParents = z.object({ parents: z.array(WorkProjectParent) });
export type WorkProjectParents = z.infer<typeof WorkProjectParents>;

/** `POST /api/v1/work-projects`: a unit of kind `project`; the creator becomes its lead (D-13). */
export const CreateWorkProjectRequest = z.strictObject({
  name: z.string().trim().min(1).max(WORK_PROJECT_LIMITS.nameMax),
  parentId: Id,
});
export type CreateWorkProjectRequest = z.infer<typeof CreateWorkProjectRequest>;

/** `GET /api/v1/work-projects/:unitId` (404 without project access, never an existence leak). */
export const WorkProjectDetail = z.object({
  id: Id,
  name: UnitName,
  parentId: Id,
  trail: Trail,
  defaultVisibility: ProjectDefaultVisibility,
  /** Who can open the project: members ∪ members of its teams (admins are a role, never counted). */
  access: z.object({
    count: z.number().int().nonnegative(),
    people: z.array(WorkProjectPerson).max(WORK_PROJECT_LIMITS.accessPeople),
  }),
  teams: z.array(WorkProjectTeam),
  repos: z.array(WorkProjectRepo),
  /**
   * Decided by the API resolver (UI gating only): `manage` = `work_project.manage` on the project (default switch,
   * repositories); `assignTeams` = `work_project.manage` on its parent; `members` = `unit.members.manage` on it;
   * `open` = `work_session.read` on it (project access or the admin rule). `open: false` is a manager outside the
   * project (D-14): they shape it but see none of its sessions (07.9-13, additive; absent on older payloads).
   */
  viewerCan: z.object({
    manage: z.boolean(),
    assignTeams: z.boolean(),
    members: z.boolean(),
    open: z.boolean().optional(),
    /** 07.22 (D-17): may archive or restore the project (`work_project.manage` on it). Absent = an older API. */
    archive: z.boolean().optional(),
    /** ADR-0132: may delete the project (`work_project.manage` on it). Absent = an older API. */
    delete: z.boolean().optional(),
  }),
  /**
   * 07.13.1.1 (D-08, PD-16): the project's session naming rule, added after the organization's. Shown to everyone who
   * can open the project page, editable by `work_project.manage`. Untrusted wording data. null = none; absent = an
   * older API.
   */
  namingRule: NamingRule.nullable().optional(),
  /** 07.22 (R12): the project's first leads by name, for the page header. Absent = an older API. */
  leads: z.array(WorkProjectLead).max(WORK_PROJECT_LIMITS.leadsMax).optional(),
  /** 07.22 (D-17): when and by whom the project was archived; null = active; absent = an older API. */
  archived: WorkProjectArchived.nullable().optional(),
});
export type WorkProjectDetail = z.infer<typeof WorkProjectDetail>;

/**
 * `PATCH /api/v1/work-projects/:unitId`: the default audience of new sessions (existing sessions never change) and,
 * from 07.13.1.1 (D-08), the project's naming rule (null or blank = none). At least one key; nothing else.
 */
export const UpdateWorkProjectRequest = z
  .strictObject({
    defaultVisibility: ProjectDefaultVisibility.optional(),
    namingRule: NamingRule.nullable().optional(),
  })
  .refine((body) => body.defaultVisibility !== undefined || body.namingRule !== undefined, {
    message: "nothing_to_update",
  });
export type UpdateWorkProjectRequest = z.infer<typeof UpdateWorkProjectRequest>;

/** `POST /api/v1/work-projects/:unitId/teams`. */
export const AssignWorkProjectTeamRequest = z.strictObject({ unitId: Id });
export type AssignWorkProjectTeamRequest = z.infer<typeof AssignWorkProjectTeamRequest>;

/** `GET /api/v1/work-projects/:unitId/assignable-teams?q=`: teams and departments not assigned yet. */
export const AssignableTeams = z.object({ teams: z.array(WorkProjectTeam) });
export type AssignableTeams = z.infer<typeof AssignableTeams>;

/** `POST /api/v1/work-projects/:unitId/repos`: link a repository (one team project per repository). */
export const LinkWorkProjectRepoRequest = z.strictObject({ projectId: Id });
export type LinkWorkProjectRepoRequest = z.infer<typeof LinkWorkProjectRepoRequest>;

/**
 * `GET /api/v1/work-projects/:unitId/linkable-repos`: repositories on devices the caller can use, grouped by device;
 * `linkedTo` names the team project a repository already belongs to (shown, not linkable), only when the caller can
 * open it; `linkedToHidden` marks a repository linked to a project the caller cannot open (D-14; absent = false).
 */
export const LinkableRepos = z.object({
  devices: z.array(
    z.object({
      deviceId: Id,
      deviceName: DeviceName,
      deviceOnline: z.boolean(),
      repos: z.array(
        z.object({
          projectId: Id,
          name: RepoName,
          linkedTo: TeamProjectRef.nullable(),
          linkedToHidden: z.boolean().optional(),
        }),
      ),
    }),
  ),
});
export type LinkableRepos = z.infer<typeof LinkableRepos>;

/** `GET /api/v1/work-projects/:unitId/repos/:projectId/impact`: sessions that become personal if it is unlinked. */
export const RepoUnlinkImpact = z.object({ sessions: z.number().int().nonnegative() });
export type RepoUnlinkImpact = z.infer<typeof RepoUnlinkImpact>;

/** Durable `work_project.updated` on `org:<id>`: a team project's teams, repositories or default changed (ids only). */
export const WorkProjectUpdatedEvent = z.object({ unitId: Id });
export type WorkProjectUpdatedEvent = z.infer<typeof WorkProjectUpdatedEvent>;

// ---------------------------------------------------------------- folder names and clone URLs (Phase 07.22, D-04, D-06)

/** The longest folder name a project or team folder gets on a device (UI-SPEC R5). */
export const FOLDER_SLUG_MAX = 64;

/**
 * A folder name on a device (D-04): lowercase ASCII letters, digits and inner dashes, 1..64 characters, starting and
 * ending with a letter or digit. It can never be `.`, `..`, `.git`, hidden, absolute, a drive or contain a separator,
 * so a device joins it under its managed root without any other escaping (principle 7, Pitfall 5).
 */
export const FolderSlug = z
  .string()
  .max(FOLDER_SLUG_MAX)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, { message: "invalid_folder_slug" });
export type FolderSlug = z.infer<typeof FolderSlug>;

/** Names Windows refuses as a file or folder name, whatever follows them (`con`, `com1`…). */
const WINDOWS_DEVICE_NAMES: ReadonlySet<string> = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

const trimDashes = (value: string): string => value.replace(/^-+|-+$/g, "");

/**
 * The folder name a typed project or team name becomes, or "" when nothing usable is left (D-04, UI-SPEC R5). One pure
 * function shared by the web preview, the API and the daemon so the preview always equals the folder: NFKD, combining
 * marks stripped, lowercase, every run of characters outside `a-z0-9` becomes one `-`, dashes trimmed, cut to 64 and
 * trimmed again; a bare Windows device name (`con`, `nul`, `lpt9`…) gets `-1`. Never a dot, so never `..` or hidden.
 */
export function folderSlugBase(name: string): string {
  const ascii = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  const slug = trimDashes(trimDashes(ascii).slice(0, FOLDER_SLUG_MAX));
  return WINDOWS_DEVICE_NAMES.has(slug) ? `${slug}-1` : slug;
}

/** `folderSlugBase(name)`, or `project` when the name has no usable character (an emoji, only dots…). */
export function folderSlug(name: string): FolderSlug {
  return folderSlugBase(name) || "project";
}

/**
 * The `n`th free variant of a folder name (`spring-campaign-2`, …), cut so the result still fits 64 characters and
 * matches `FolderSlug`. Throws `RangeError` for `n < 2`, a non-integer or a slug outside the grammar (a caller bug).
 */
export function withFolderSuffix(slug: string, n: number): FolderSlug {
  if (!Number.isSafeInteger(n) || n < 2)
    throw new RangeError("folder suffix must be an integer of at least 2");
  if (!FolderSlug.safeParse(slug).success) throw new RangeError("not a folder slug");
  const suffix = `-${n}`;
  const result = `${trimDashes(slug.slice(0, FOLDER_SLUG_MAX - suffix.length))}${suffix}`;
  if (!FolderSlug.safeParse(result).success) throw new RangeError("folder suffix too long");
  return result;
}

/** The longest clone URL accepted anywhere (request, stored command payload, device). */
export const CLONE_URL_MAX = 2048;

/**
 * Why a clone URL's shape is refused (D-06). The refusal is a code only: it never repeats the URL, which may carry a
 * token the member pasted by mistake (principle 8). A URL with credentials is never stored.
 */
export const CloneUrlRefusal = z.enum(["invalid", "https_only", "credentials_in_url", "query_not_allowed"]);
export type CloneUrlRefusal = z.infer<typeof CloneUrlRefusal>;

/** A path segment of a repository URL (GitHub, GitLab groups, Bitbucket, Codeberg): no encoding, no separator. */
const REPO_SEGMENT = /^[A-Za-z0-9_.~-]+$/;
/** GitLab nests groups; anything deeper is not a repository URL. */
const REPO_SEGMENTS_MAX = 10;

/**
 * Visible ASCII only: WHATWG would silently drop tabs and newlines, turn a backslash into `/` and punycode a Unicode host, so
 * the text a device hands to git could differ from the URL that was checked. Such a URL is refused instead.
 */
function isPrintableAscii(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x21 || code > 0x7e || code === 0x5c) return false;
  }
  return true;
}

export type CloneUrlShape =
  | { ok: true; host: string; port: number; ownerRepo: string; repoName: string }
  | { ok: false; reason: CloneUrlRefusal };

/**
 * The shape check of a Git URL to copy (D-06), run the same way by the web, the API and the device: `https:` only, no
 * userinfo (not even an empty `@`), no query and no fragment (not even an empty `?` or `#`), and a path of at least
 * `owner/repo`. Returns the lowercase host without its trailing dot, the port (443 when absent), the path as
 * `owner/repo` (GitLab: `group/sub/repo`) and the repository name without `.git`. Which host and port are allowed is
 * the organization's policy, decided later by the API with `@ocw/egress-policy` and again on the device.
 */
export function checkCloneUrlShape(raw: string): CloneUrlShape {
  if (raw.length === 0 || raw.length > CLONE_URL_MAX || !isPrintableAscii(raw))
    return { ok: false, reason: "invalid" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "https_only" };
  // WHATWG drops an empty userinfo (`https://@host`) and an empty query or fragment, so the raw text decides too.
  const afterScheme = raw.slice(raw.indexOf("//") + 2);
  const authority = afterScheme.split(/[/?#\\]/, 1)[0] ?? "";
  if (url.username !== "" || url.password !== "" || authority.includes("@")) {
    return { ok: false, reason: "credentials_in_url" };
  }
  if (url.search !== "" || url.hash !== "" || raw.includes("?") || raw.includes("#")) {
    return { ok: false, reason: "query_not_allowed" };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "") return { ok: false, reason: "invalid" };
  const segments = url.pathname.split("/").slice(1);
  if (segments.at(-1) === "") segments.pop();
  if (segments.length < 2 || segments.length > REPO_SEGMENTS_MAX) return { ok: false, reason: "invalid" };
  if (!segments.every((segment) => REPO_SEGMENT.test(segment) && segment !== "." && segment !== "..")) {
    return { ok: false, reason: "invalid" };
  }
  const last = segments.length - 1;
  const repoName = (segments[last] ?? "").replace(/\.git$/, "");
  if (repoName === "" || repoName === "." || repoName === "..") return { ok: false, reason: "invalid" };
  segments[last] = repoName;
  return {
    ok: true,
    host,
    port: url.port === "" ? 443 : Number(url.port),
    ownerRepo: segments.join("/"),
    repoName,
  };
}

/** A Git URL to copy whose shape `checkCloneUrlShape` accepts; the refusal message is a code, never the URL. */
export const CloneUrl = z
  .string()
  .max(CLONE_URL_MAX)
  .refine((raw) => checkCloneUrlShape(raw).ok, { message: "clone_url_invalid" });
export type CloneUrl = z.infer<typeof CloneUrl>;

// ---------------------------------------------------------------- creating a project with its folder (07.22, D-07, R9)

/**
 * A folder relative to a device's managed projects root, for display only (principle 7): `team/project` or a single
 * segment, each a `FolderSlug`. So it can never start with `/` or `~`, hold `..`, a backslash or a drive letter.
 */
export const RelativeFolder = z
  .string()
  .max(200)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)?$/, {
    message: "invalid_relative_folder",
  });
export type RelativeFolder = z.infer<typeof RelativeFolder>;

/**
 * A project name a device's folder can be announced under: no separator and nothing that reads as a path, which the
 * server never stores from a device (principle 7).
 */
export const projectNameAnnounceable = (name: string) =>
  !/[\\/]/.test(name) && !/^(?:~|file:)/i.test(name.trim());

/**
 * What the new project's folder is: an empty Git repository, a copy of a public https repository, or (ADR-0128) a folder
 * that already exists on the requester's own computer. `folder` is the device's own short-lived reference to it, from its
 * folder list or its native picker: never a path (principle 7).
 */
export const WorkProjectCreationSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("empty") }),
  z.strictObject({ kind: z.literal("clone"), url: CloneUrl }),
  z.strictObject({ kind: z.literal("folder"), folder: z.uuid() }),
]);
export type WorkProjectCreationSource = z.infer<typeof WorkProjectCreationSource>;
export const WorkProjectCreationSourceKind = z.enum(["empty", "clone", "folder"]);
export type WorkProjectCreationSourceKind = z.infer<typeof WorkProjectCreationSourceKind>;

/**
 * `POST /api/v1/work-projects/creations` → 202 `WorkProjectCreation` (D-07): a team project under `parentId` with its
 * folder on `deviceId`. The team project exists only once the device reported the folder (D-21). The device picks the
 * folder name from `folderSlug(name)`; a URL with credentials is refused here and never stored (principle 8).
 */
export const WorkProjectCreationRequest = z.strictObject({
  name: z.string().trim().min(1).max(WORK_PROJECT_LIMITS.nameMax),
  /** The team or department; null = a personal project on one of the requester's own devices (ADR-0106). */
  parentId: Id.nullable(),
  deviceId: Id,
  source: WorkProjectCreationSource,
});
export type WorkProjectCreationRequest = z.infer<typeof WorkProjectCreationRequest>;

/** Where a creation stands. */
export const WorkProjectCreationState = z.enum(["pending", "done", "failed"]);
export type WorkProjectCreationState = z.infer<typeof WorkProjectCreationState>;

/** The step the live progress line shows (UI-SPEC § 2.4, R9): `creating` / `cloning` while pending. */
export const WorkProjectCreationPhase = z.enum(["creating", "cloning", "done", "failed"]);
export type WorkProjectCreationPhase = z.infer<typeof WorkProjectCreationPhase>;

/**
 * Why a creation was refused (at request time, HTTP 4xx) or failed (asynchronously, `state: "failed"`). Fixed codes
 * only: never git's output, a path or the URL (the web maps each to its own sentence, UI-SPEC § 2.5).
 */
export const WorkProjectCreationError = z.enum([
  // request time
  "not_allowed",
  "parent_invalid",
  "name_taken",
  "device_not_usable",
  "device_offline",
  "device_not_accepting",
  "clone_unsupported",
  "clone_url_invalid",
  "clone_host_not_allowed",
  "clone_address_refused",
  "too_many_pending",
  /** ADR-0128: the device's runtime is older than choosing a folder. */
  "folder_unsupported",
  // asynchronous: reported by the device (`ProjectCreateErrorCode`)
  "root_unavailable",
  "git_missing",
  "git_too_old",
  "clone_refused",
  "clone_redirect",
  "clone_auth_required",
  "clone_not_found",
  "clone_too_large",
  "clone_timeout",
  "clone_failed",
  "team_folder_full",
  "create_failed",
  /** ADR-0128: the chosen folder is gone, or its reference expired (the runtime restarted). */
  "folder_unavailable",
  /** ADR-0128: a folder that can't be a project (the home folder, a system folder, the runtime's own). */
  "folder_refused",
  /** ADR-0128: the folder is already a project on that device. */
  "folder_in_use",
  // asynchronous: decided by the API
  "runtime_too_old",
  "undeliverable",
  "expired",
  "no_longer_allowed",
  "invalid",
]);
export type WorkProjectCreationError = z.infer<typeof WorkProjectCreationError>;

/** A Git site's host name as the API reports it (lowercase DNS name, no scheme, port or path). */
const HostName = z.string().min(1).max(253);

/**
 * A pending creation is creating or cloning with no result and no error; a done one has the project, its folder row and
 * the folder; a failed one has an error and no result.
 */
function isConsistentCreation(creation: {
  parentId: string | null;
  state: WorkProjectCreationState;
  phase: WorkProjectCreationPhase;
  error: WorkProjectCreationError | null;
  unitId: string | null;
  folderId: string | null;
  folder: string | null;
}): boolean {
  const anyResult = creation.unitId !== null || creation.folderId !== null || creation.folder !== null;
  switch (creation.state) {
    case "pending":
      return (
        (creation.phase === "creating" || creation.phase === "cloning") &&
        creation.error === null &&
        !anyResult
      );
    case "done":
      return (
        creation.phase === "done" &&
        creation.error === null &&
        // ADR-0106: a personal project has no team project.
        (creation.unitId !== null || creation.parentId === null) &&
        creation.folderId !== null &&
        creation.folder !== null
      );
    case "failed":
      return creation.phase === "failed" && creation.error !== null && !anyResult;
  }
}

/**
 * One creation, as `POST` and `GET /api/v1/work-projects/creations/:id` (requester only) return it. On `done`, `unitId`
 * is the new team project, `folderId` its repository row (`app.projects`, what New session picks) and `folder` the
 * root-relative folder the device created (`suffixed` when the name was taken and `-2`… was added). `cloneHost` only,
 * never the clone URL (a repository path can be sensitive).
 */
export const WorkProjectCreation = z
  .object({
    id: Id,
    state: WorkProjectCreationState,
    phase: WorkProjectCreationPhase,
    name: UnitName,
    /** Null for a personal project (ADR-0106), which also has no `unitId` once done. */
    parentId: Id.nullable(),
    deviceId: Id,
    sourceKind: WorkProjectCreationSourceKind,
    cloneHost: HostName.nullable(),
    error: WorkProjectCreationError.nullable(),
    unitId: Id.nullable(),
    folderId: Id.nullable(),
    folder: RelativeFolder.nullable(),
    suffixed: z.boolean(),
    createdAt: IsoDateTime,
    expiresAt: IsoDateTime,
  })
  .superRefine((creation, ctx) => {
    if (!isConsistentCreation(creation)) ctx.addIssue({ code: "custom", message: "inconsistent_creation" });
  });
export type WorkProjectCreation = z.infer<typeof WorkProjectCreation>;

/**
 * A device the viewer may create a project on (R1): online, announcing project creation with a root set up, switched
 * on, and usable by the viewer (`device.use`). Servers and the viewer's own computer only (UI-SPEC § 2.3). Only
 * 07.22+ daemons announce project creation, and they always report their host kind. `clone` = it can copy from Git.
 */
export const WorkProjectCreationTarget = z.object({
  deviceId: Id,
  name: DeviceName,
  hostKind: z.enum(["desktop", "service"]),
  online: z.boolean(),
  mine: z.boolean(),
  clone: z.boolean(),
  /** ADR-0128: the viewer can choose a folder that already exists there (their own device, a recent runtime). */
  folders: z.boolean().default(false),
  /**
   * ADR-0106: whether a project can be created there now. The viewer's own devices are listed even when not, with why:
   * `offline`, `no_root` (no projects folder set up), `off` (creation switched off), `too_old` (the daemon predates it).
   */
  // Defaults: a stored agent card (`WorkProjectCardView.device`) from before ADR-0106 still parses.
  ready: z.boolean().default(true),
  reason: z.enum(["offline", "no_root", "off", "too_old"]).nullable().default(null),
});
export type WorkProjectCreationTarget = z.infer<typeof WorkProjectCreationTarget>;

/** `GET /api/v1/work-projects/creation-targets`: where the viewer may create, and the organization's Git sites. */
export const WorkProjectCreationTargets = z.object({
  devices: z.array(WorkProjectCreationTarget),
  cloneHosts: z.array(HostName).max(WORK_PROJECT_LIMITS.cloneHostsMax),
});
export type WorkProjectCreationTargets = z.infer<typeof WorkProjectCreationTargets>;

// ---------------------------------------------------------------- choosing a folder that already exists (ADR-0128)

/** The most folders one level lists; more are cut (`truncated`). */
export const DEVICE_FOLDERS_MAX = 500;

/** One folder's own name, for display: never a separator or a control character, so never a path (principle 7). */
export const DeviceFolderName = z
  .string()
  .min(1)
  .max(255)
  .refine((n) => !/[/\\\p{Cc}]/u.test(n) && n !== "." && n !== "..", { message: "invalid_folder_name" });
export type DeviceFolderName = z.infer<typeof DeviceFolderName>;

export const DeviceFolder = z.strictObject({
  /** The device's own random reference, valid for a while on that running device only. */
  id: z.uuid(),
  name: DeviceFolderName,
  git: z.boolean(),
  /** Already a project on that device: it can be opened to look inside, not chosen again. */
  project: z.boolean(),
});
export type DeviceFolder = z.infer<typeof DeviceFolder>;

/** `GET /api/v1/devices/:id/folders?in=`: the folders inside one (the home folder without `in`), its owner only. */
export const DeviceFolderList = z.strictObject({
  folders: z.array(DeviceFolder).max(DEVICE_FOLDERS_MAX),
  truncated: z.boolean(),
});
export type DeviceFolderList = z.infer<typeof DeviceFolderList>;
export const DeviceFolderQuery = z.strictObject({ in: z.uuid().optional() });
export type DeviceFolderQuery = z.infer<typeof DeviceFolderQuery>;

/** `work_project.creation` on the requester's `user:` stream: a creation changed (re-read it by id). */
export const WorkProjectCreationEvent = z.object({ creationId: Id });
export type WorkProjectCreationEvent = z.infer<typeof WorkProjectCreationEvent>;

/**
 * Durable `work_project.created` on each notified lead's own `user:<id>` stream (07.22-12, D-01: the active leads of the
 * parent, else of the nearest ancestor with leads; never the creator): a team project was created with its folder (ids
 * only). The organization hears only `work_project.updated` on `org:<id>`.
 */
export const WorkProjectCreatedEvent = z.object({ unitId: Id, parentId: Id, actorId: Id });
export type WorkProjectCreatedEvent = z.infer<typeof WorkProjectCreatedEvent>;
