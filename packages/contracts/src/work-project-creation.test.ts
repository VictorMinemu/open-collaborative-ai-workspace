import { describe, expect, it } from "vitest";
import {
  CloneUrl,
  checkCloneUrlShape,
  FOLDER_SLUG_MAX,
  FolderSlug,
  folderSlug,
  folderSlugBase,
  RelativeFolder,
  WorkProjectArchived,
  WorkProjectCreatedEvent,
  WorkProjectCreation,
  WorkProjectCreationError,
  WorkProjectCreationEvent,
  WorkProjectCreationRequest,
  WorkProjectCreationTargets,
  WorkProjectDetail,
  WorkProjectParent,
  WorkProjectSummary,
  withFolderSuffix,
} from "./work-projects";

const WINDOWS_DEVICE_NAMES = [
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
];

/** A small deterministic generator, so the hostile-name table is the same on every run. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const HOSTILE_PIECES = [
  ".",
  "..",
  "/",
  "\\",
  "~",
  " ",
  "-",
  "_",
  ":",
  "C:\\",
  "\u0000",
  "\n",
  "é",
  "Ｓ",
  "ſ",
  "İ",
  "ß",
  "🎉",
  "👩‍💻",
  "\u0301",
  "CON",
  "nul",
  "lpt1",
  ".git",
  "a",
  "Z",
  "7",
  "Crème",
  "日本",
  "\u202e",
];

function hostileName(next: () => number): string {
  const parts = 1 + Math.floor(next() * 12);
  let out = "";
  for (let i = 0; i < parts; i++) out += HOSTILE_PIECES[Math.floor(next() * HOSTILE_PIECES.length)] ?? "";
  if (next() < 0.1) out = out.repeat(40);
  return out;
}

describe("folderSlug (D-04, UI-SPEC R5)", () => {
  it.each([
    ["Spring campaign", "spring-campaign"],
    ["Ｓpring", "spring"],
    ["éé", "ee"],
    ["Crème Brûlée!!", "creme-brulee"],
    ["🎉", "project"],
    ["../x", "x"],
    ["/etc", "etc"],
    ["C:\\x", "c-x"],
    [".git", "git"],
    ["..", "project"],
    ["con", "con-1"],
    ["CON", "con-1"],
    ["nul", "nul-1"],
    ["COM9", "com9-1"],
    ["LPT9.txt", "lpt9-txt"],
    ["com10", "com10"],
    ["  --Hello__World--  ", "hello-world"],
  ])("%j → %j", (name, slug) => {
    expect(folderSlug(name)).toBe(slug);
    expect(FolderSlug.safeParse(slug).success).toBe(true);
  });

  it("folderSlugBase is empty when nothing usable is left; folderSlug falls back to project", () => {
    expect(folderSlugBase("🎉")).toBe("");
    expect(folderSlugBase("...///")).toBe("");
    expect(folderSlugBase("")).toBe("");
    expect(folderSlug("")).toBe("project");
  });

  it("cuts a long name to 64 characters with no trailing dash", () => {
    const long = `${"a".repeat(63)} ${"b".repeat(236)}`;
    const slug = folderSlug(long);
    expect(slug).toHaveLength(63);
    expect(slug.endsWith("-")).toBe(false);
    const plain = folderSlug("x".repeat(300));
    expect(plain).toHaveLength(FOLDER_SLUG_MAX);
    expect(FolderSlug.safeParse(plain).success).toBe(true);
  });

  it("every output of a 200-case hostile table matches the grammar and is never reserved", () => {
    const next = lcg(0x07_22_02);
    for (let i = 0; i < 200; i++) {
      const name = hostileName(next);
      const slug = folderSlug(name);
      expect(FolderSlug.safeParse(slug).success, `${JSON.stringify(name)} → ${slug}`).toBe(true);
      expect(slug.length).toBeLessThanOrEqual(FOLDER_SLUG_MAX);
      expect(WINDOWS_DEVICE_NAMES).not.toContain(slug);
      expect(slug).not.toMatch(/[./\\]/);
    }
  });

  it("FolderSlug refuses dots, separators, hidden, reserved shapes and long values", () => {
    for (const bad of [
      "",
      ".",
      "..",
      ".git",
      "-a",
      "a-",
      "A",
      "a/b",
      "a\\b",
      "/a",
      "a b",
      "é",
      "x".repeat(65),
    ]) {
      expect(FolderSlug.safeParse(bad).success, bad).toBe(false);
    }
    expect(FolderSlug.safeParse("a").success).toBe(true);
    expect(FolderSlug.safeParse("x".repeat(64)).success).toBe(true);
  });
});

describe("withFolderSuffix", () => {
  it("adds -n to a short slug", () => {
    expect(withFolderSuffix("spring-campaign", 2)).toBe("spring-campaign-2");
  });

  it("cuts the base so the result stays within 64 characters", () => {
    const base = "a".repeat(64);
    const suffixed = withFolderSuffix(base, 12);
    expect(suffixed).toBe(`${"a".repeat(61)}-12`);
    expect(suffixed).toHaveLength(64);
    expect(FolderSlug.safeParse(suffixed).success).toBe(true);
  });

  it("re-trims a dash left at the cut", () => {
    const base = `${"a".repeat(60)}-bcd`;
    expect(withFolderSuffix(base, 12)).toBe(`${"a".repeat(60)}-12`);
  });

  it("refuses a suffix below 2, a non-integer and a slug outside the grammar", () => {
    expect(() => withFolderSuffix("a", 1)).toThrow(RangeError);
    expect(() => withFolderSuffix("a", 2.5)).toThrow(RangeError);
    expect(() => withFolderSuffix("../a", 2)).toThrow(RangeError);
  });
});

describe("checkCloneUrlShape (D-06, principle 8)", () => {
  it("accepts an https repository URL and splits it", () => {
    expect(checkCloneUrlShape("https://github.com/acme/site")).toEqual({
      ok: true,
      host: "github.com",
      port: 443,
      ownerRepo: "acme/site",
      repoName: "site",
    });
  });

  it("strips .git and a trailing slash, lowercases the host and drops its trailing dot", () => {
    expect(checkCloneUrlShape("https://GitHub.com./acme/site.git")).toEqual({
      ok: true,
      host: "github.com",
      port: 443,
      ownerRepo: "acme/site",
      repoName: "site",
    });
    const slash = checkCloneUrlShape("https://gitlab.com/group/sub/app/");
    expect(slash).toMatchObject({ ok: true, ownerRepo: "group/sub/app", repoName: "app" });
  });

  it("keeps a non-default port for the host policy to decide", () => {
    expect(checkCloneUrlShape("https://github.com:8443/a/b")).toMatchObject({ ok: true, port: 8443 });
    expect(checkCloneUrlShape("https://github.com:443/a/b")).toMatchObject({ ok: true, port: 443 });
  });

  it.each([
    ["http://github.com/a/b", "https_only"],
    ["ssh://git@github.com/a/b", "https_only"],
    ["file:///etc/passwd", "https_only"],
    ["https://u:p@github.com/a/b", "credentials_in_url"],
    ["https://token@github.com/a/b", "credentials_in_url"],
    ["https://@github.com/a/b", "credentials_in_url"],
    ["https://github.com/a/b?x=1", "query_not_allowed"],
    ["https://github.com/a/b?", "query_not_allowed"],
    ["https://github.com/a/b#f", "query_not_allowed"],
    ["https://github.com/a/b#", "query_not_allowed"],
    ["git@github.com:a/b", "invalid"],
    ["not a url", "invalid"],
    ["", "invalid"],
    ["https://github.com", "invalid"],
    ["https://github.com/acme", "invalid"],
    ["https://github.com/acme/.git", "invalid"],
    ["https://github.com/a%2Fb/c", "invalid"],
    ["https://github.com/a//b", "invalid"],
    ["https://github.com/a/b\\c", "invalid"],
    [" https://github.com/a/b", "invalid"],
    ["https://github.com/a/b\n", "invalid"],
    ["https://git\thub.com/a/b", "invalid"],
    ["https://gïthub.com/a/b", "invalid"],
    [`https://github.com/a/${"b".repeat(2100)}`, "invalid"],
  ])("%j → %s, without repeating the URL", (raw, reason) => {
    const result = checkCloneUrlShape(raw);
    expect(result).toEqual({ ok: false, reason });
  });

  it("CloneUrl accepts only what the shape check accepts", () => {
    expect(CloneUrl.safeParse("https://github.com/acme/site").success).toBe(true);
    expect(CloneUrl.safeParse("https://token@github.com/a/b").success).toBe(false);
    expect(CloneUrl.safeParse("http://github.com/a/b").success).toBe(false);
  });

  it("a CloneUrl refusal never carries the URL", () => {
    const secret = "https://ghp_supersecret@github.com/a/b";
    const parsed = CloneUrl.safeParse(secret);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).not.toContain("supersecret");
  });
});

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const at = "2026-12-08T10:00:00.000Z";

describe("WorkProjectCreationRequest (D-07, R9)", () => {
  const base = { name: "Spring campaign", parentId: uuid(1), deviceId: uuid(2), source: { kind: "empty" } };

  it("accepts an empty folder and an https copy", () => {
    expect(WorkProjectCreationRequest.parse(base).source).toEqual({ kind: "empty" });
    const clone = { ...base, source: { kind: "clone", url: "https://github.com/acme/site" } };
    expect(WorkProjectCreationRequest.parse(clone).source).toEqual(clone.source);
    expect(WorkProjectCreationRequest.parse({ ...base, name: "  Spring  " }).name).toBe("Spring");
  });

  it("refuses an extra key, an empty name, a URL with credentials and an unknown source", () => {
    expect(WorkProjectCreationRequest.safeParse({ ...base, folder: "/etc" }).success).toBe(false);
    expect(WorkProjectCreationRequest.safeParse({ ...base, name: "   " }).success).toBe(false);
    expect(WorkProjectCreationRequest.safeParse({ ...base, name: "x".repeat(81) }).success).toBe(false);
    const creds = { ...base, source: { kind: "clone", url: "https://token@github.com/a/b" } };
    expect(WorkProjectCreationRequest.safeParse(creds).success).toBe(false);
    expect(WorkProjectCreationRequest.safeParse({ ...base, source: { kind: "zip" } }).success).toBe(false);
    const extra = { ...base, source: { kind: "empty", path: "/tmp" } };
    expect(WorkProjectCreationRequest.safeParse(extra).success).toBe(false);
  });

  it("ADR-0106: a null parent asks for a personal project; a missing one is still refused", () => {
    expect(WorkProjectCreationRequest.parse({ ...base, parentId: null }).parentId).toBeNull();
    const { parentId: _omit, ...missing } = base;
    expect(WorkProjectCreationRequest.safeParse(missing).success).toBe(false);
  });
});

describe("RelativeFolder (principle 7)", () => {
  it("accepts one or two folder slugs", () => {
    expect(RelativeFolder.safeParse("marketing/spring-campaign-2").success).toBe(true);
    expect(RelativeFolder.safeParse("spring").success).toBe(true);
  });

  it.each([
    "/Users/x/OCW Projects/a",
    "/marketing/a",
    "~/a",
    "~",
    "../a",
    "marketing/..",
    "marketing\\a",
    "C:/a",
    "c:\\a",
    "a/b/c",
    "a//b",
    "a/",
    "",
    ".git/a",
  ])("refuses %j", (folder) => {
    expect(RelativeFolder.safeParse(folder).success).toBe(false);
  });
});

describe("WorkProjectCreation (R9, D-21)", () => {
  const pending = {
    id: uuid(10),
    state: "pending",
    phase: "creating",
    name: "Spring campaign",
    parentId: uuid(1),
    deviceId: uuid(2),
    sourceKind: "empty",
    cloneHost: null,
    error: null,
    unitId: null,
    folderId: null,
    folder: null,
    suffixed: false,
    createdAt: at,
    expiresAt: "2026-12-08T10:15:00.000Z",
  } as const;

  it("parses a pending, a done and a failed creation", () => {
    expect(WorkProjectCreation.parse(pending).state).toBe("pending");
    const cloning = { ...pending, phase: "cloning", sourceKind: "clone", cloneHost: "github.com" };
    expect(WorkProjectCreation.parse(cloning).phase).toBe("cloning");
    const done = {
      ...pending,
      state: "done",
      phase: "done",
      unitId: uuid(11),
      folderId: uuid(12),
      folder: "marketing/spring-campaign-2",
      suffixed: true,
    };
    expect(WorkProjectCreation.parse(done).folder).toBe("marketing/spring-campaign-2");
    const failed = { ...pending, state: "failed", phase: "failed", error: "clone_not_found" };
    expect(WorkProjectCreation.parse(failed).error).toBe("clone_not_found");
  });

  it("refuses an absolute or escaping folder", () => {
    const done = { ...pending, state: "done", phase: "done", unitId: uuid(11), folderId: uuid(12) };
    for (const folder of ["/marketing/a", "~/a", "../a", "marketing\\a", "C:\\a"]) {
      expect(WorkProjectCreation.safeParse({ ...done, folder }).success, folder).toBe(false);
    }
  });

  it("keeps state, phase and result consistent", () => {
    expect(WorkProjectCreation.safeParse({ ...pending, phase: "done" }).success).toBe(false);
    expect(WorkProjectCreation.safeParse({ ...pending, state: "done", phase: "done" }).success).toBe(false);
    expect(WorkProjectCreation.safeParse({ ...pending, state: "failed", phase: "failed" }).success).toBe(
      false,
    );
    expect(WorkProjectCreation.safeParse({ ...pending, error: "expired" }).success).toBe(false);
  });

  it("ADR-0106: a done personal project has a folder and no team project; a team one still needs it", () => {
    const done = { ...pending, state: "done", phase: "done", folderId: uuid(12), folder: "personal/side" };
    expect(WorkProjectCreation.safeParse({ ...done, parentId: null }).success).toBe(true);
    expect(WorkProjectCreation.safeParse(done).success).toBe(false);
    expect(WorkProjectCreation.safeParse({ ...done, parentId: null, folderId: null }).success).toBe(false);
  });

  it("knows every request-time and asynchronous error code", () => {
    for (const code of [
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
      "runtime_too_old",
      "undeliverable",
      "expired",
      "no_longer_allowed",
      "invalid",
    ]) {
      expect(WorkProjectCreationError.safeParse(code).success, code).toBe(true);
    }
    expect(WorkProjectCreationError.safeParse("git: fatal: /Users/x").success).toBe(false);
  });
});

describe("WorkProjectCreationTargets and events", () => {
  it("parses the devices the viewer may create on and the allowed Git sites", () => {
    const targets = {
      devices: [
        {
          deviceId: uuid(2),
          name: "Company server",
          hostKind: "service",
          online: true,
          mine: false,
          clone: true,
          folders: false,
          ready: true,
          reason: null,
        },
        {
          deviceId: uuid(3),
          name: "Home laptop",
          hostKind: "desktop",
          online: false,
          mine: true,
          clone: false,
          folders: true,
          ready: false,
          reason: "offline",
        },
      ],
      cloneHosts: ["github.com"],
    };
    expect(WorkProjectCreationTargets.parse(targets)).toEqual(targets);
    const unknown = { ...targets, devices: [{ ...targets.devices[1], reason: "asleep" }] };
    expect(WorkProjectCreationTargets.safeParse(unknown).success).toBe(false);
    // A device stored in an agent card before ADR-0106 still parses (ready, no reason).
    const { ready: _r, reason: _n, folders: _f, ...stored } = targets.devices[0]!;
    expect(WorkProjectCreationTargets.parse({ ...targets, devices: [stored] }).devices[0]).toMatchObject({
      ready: true,
      reason: null,
      folders: false,
    });
    const bad = { ...targets, devices: [{ ...targets.devices[0], hostKind: "vm" }] };
    expect(WorkProjectCreationTargets.safeParse(bad).success).toBe(false);
  });

  it("events carry ids only", () => {
    expect(WorkProjectCreationEvent.parse({ creationId: uuid(10) })).toEqual({ creationId: uuid(10) });
    const created = { unitId: uuid(11), parentId: uuid(1), actorId: uuid(3) };
    expect(WorkProjectCreatedEvent.parse(created)).toEqual(created);
  });
});

describe("parent, detail and summary additions (R7, R12, D-17)", () => {
  const parent = { id: uuid(1), name: "Marketing", kind: "team", trail: ["Marketing"], topId: uuid(1) };
  const archived = { at, byUserId: uuid(3), byName: "Ana" };
  const detail = {
    id: uuid(11),
    name: "Spring campaign",
    parentId: uuid(1),
    trail: ["Marketing"],
    defaultVisibility: "project",
    access: { count: 1, people: [] },
    teams: [],
    repos: [],
    viewerCan: { manage: true, assignTeams: true, members: true },
  };
  const summary = {
    id: uuid(11),
    name: "Spring campaign",
    trail: ["Marketing"],
    peopleCount: 1,
    repoCount: 1,
    parent: { id: uuid(1), name: "Marketing", kind: "team" },
    top: { id: uuid(1), name: "Marketing", kind: "team", viewerIsMember: true },
    membership: "lead",
  };

  it("WorkProjectParent parses with and without viewerIsMember / viewerCanManage", () => {
    expect(WorkProjectParent.parse(parent).viewerIsMember).toBeUndefined();
    const full = { ...parent, viewerIsMember: true, viewerCanManage: false };
    expect(WorkProjectParent.parse(full)).toMatchObject({ viewerIsMember: true, viewerCanManage: false });
  });

  it("WorkProjectDetail parses leads (at most 3), archived and viewerCan.archive", () => {
    expect(WorkProjectDetail.parse(detail).leads).toBeUndefined();
    const lead = (n: number) => ({ userId: uuid(20 + n), displayName: `Lead ${n}` });
    const full = {
      ...detail,
      leads: [lead(1), lead(2), lead(3)],
      archived,
      viewerCan: { ...detail.viewerCan, archive: true },
    };
    const parsed = WorkProjectDetail.parse(full);
    expect(parsed.leads).toHaveLength(3);
    expect(parsed.archived).toEqual(archived);
    expect(parsed.viewerCan.archive).toBe(true);
    expect(WorkProjectDetail.parse({ ...detail, archived: null }).archived).toBeNull();
    expect(
      WorkProjectDetail.safeParse({ ...full, leads: [lead(1), lead(2), lead(3), lead(4)] }).success,
    ).toBe(false);
  });

  it("WorkProjectSummary parses with archived", () => {
    expect(WorkProjectSummary.parse(summary).archived).toBeUndefined();
    expect(WorkProjectSummary.parse({ ...summary, archived }).archived).toEqual(archived);
    expect(WorkProjectSummary.parse({ ...summary, archived: null }).archived).toBeNull();
    expect(WorkProjectArchived.safeParse({ ...archived, byUserId: "x" }).success).toBe(false);
  });
});
