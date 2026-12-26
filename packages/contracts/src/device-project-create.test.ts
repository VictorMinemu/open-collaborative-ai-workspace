import { describe, expect, it } from "vitest";
import { Device, UpdateDeviceRequest } from "./device";
import {
  CapabilitiesFrame,
  CommandKind,
  DEVICE_PROJECT_CREATE_VERSION,
  DeviceToServerFrame,
  FoldersListPayload,
  HelloFrame,
  ProjectCreateErrorCode,
  ProjectCreatePayload,
  ProjectCreateResultFrame,
} from "./device-link";
import { WorkProjectCreationError } from "./work-projects";
import {
  CloneHostEntry,
  DEFAULT_CLONE_HOSTS,
  DEFAULT_WORK_ZONE_POLICY,
  UpdateWorkZonePolicyRequest,
  WorkZonePolicy,
} from "./work-zone-policy";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const hello0721 = {
  type: "hello",
  protocolVersion: 1,
  device: { name: "Company server", platform: "linux", host: "service" },
  runtimes: [{ id: "claude-code", installed: true, version: "2.1.290", loggedIn: true }],
} as const;
const caps = { type: "capabilities", catalogs: [], fullAccessOptIn: false } as const;

describe("hello / capabilities projectCreate (07.22, R1)", () => {
  it("an older hello without projectCreate still parses", () => {
    expect(HelloFrame.parse(hello0721).projectCreate).toBeUndefined();
    expect(DeviceToServerFrame.safeParse(hello0721).success).toBe(true);
  });

  it("parses version 1 and refuses another version or an extra key", () => {
    const report = { version: DEVICE_PROJECT_CREATE_VERSION, root: true, clone: false };
    expect(HelloFrame.parse({ ...hello0721, projectCreate: report }).projectCreate).toEqual(report);
    expect(HelloFrame.safeParse({ ...hello0721, projectCreate: { ...report, version: 2 } }).success).toBe(
      false,
    );
    const withPath = { ...report, rootPath: "/srv/projects" };
    expect(HelloFrame.safeParse({ ...hello0721, projectCreate: withPath }).success).toBe(false);
  });

  it("capabilities re-sends it the same way", () => {
    expect(CapabilitiesFrame.parse(caps).projectCreate).toBeUndefined();
    const report = { version: 1, root: false, clone: true };
    expect(CapabilitiesFrame.parse({ ...caps, projectCreate: report }).projectCreate).toEqual(report);
    expect(CapabilitiesFrame.safeParse({ ...caps, projectCreate: { ...report, version: 2 } }).success).toBe(
      false,
    );
    expect(CapabilitiesFrame.safeParse({ ...caps, projectCreate: { ...report, root: "yes" } }).success).toBe(
      false,
    );
  });
});

describe("project.create command (D-04, D-06)", () => {
  const payload = {
    unitId: uuid(1),
    teamName: "Marketing",
    name: "Spring campaign",
    slug: "spring-campaign",
    source: { kind: "empty" },
    deadlineMs: 60_000,
  } as const;

  it("is a command kind", () => {
    expect(CommandKind.options).toContain("project.create");
  });

  it("accepts an empty folder and a copy with the allowed hosts", () => {
    expect(ProjectCreatePayload.parse(payload)).toEqual(payload);
    const clone = {
      ...payload,
      source: { kind: "clone", url: "https://github.com/acme/site", allowedHosts: ["github.com"] },
    };
    expect(ProjectCreatePayload.parse(clone).source).toEqual(clone.source);
  });

  it("refuses an escaping slug, deadlines out of bounds, an extra key and a bad URL", () => {
    expect(ProjectCreatePayload.safeParse({ ...payload, slug: "../x" }).success).toBe(false);
    expect(ProjectCreatePayload.safeParse({ ...payload, slug: "Spring" }).success).toBe(false);
    expect(ProjectCreatePayload.safeParse({ ...payload, deadlineMs: 5_000 }).success).toBe(false);
    expect(ProjectCreatePayload.safeParse({ ...payload, deadlineMs: 20 * 60_000 }).success).toBe(false);
    expect(ProjectCreatePayload.safeParse({ ...payload, path: "/srv" }).success).toBe(false);
    expect(ProjectCreatePayload.safeParse({ ...payload, teamName: "" }).success).toBe(false);
    const creds = { kind: "clone", url: "https://t@github.com/a/b", allowedHosts: ["github.com"] };
    expect(ProjectCreatePayload.safeParse({ ...payload, source: creds }).success).toBe(false);
    const many = {
      kind: "clone",
      url: "https://github.com/a/b",
      allowedHosts: Array.from({ length: 51 }, (_, i) => `h${i}.example.com`),
    };
    expect(ProjectCreatePayload.safeParse({ ...payload, source: many }).success).toBe(false);
  });
});

describe("project.create.result frame (principle 7)", () => {
  const frame = {
    type: "project.create.result",
    requestId: uuid(10),
    project: { localId: "p-1", name: "Spring campaign", gitRemote: null, defaultBranch: "main", git: true },
    folder: "marketing/spring-campaign",
    suffixed: false,
  } as const;

  it("parses with a valid announcement", () => {
    expect(DeviceToServerFrame.parse(frame)).toEqual(frame);
    expect(ProjectCreateResultFrame.parse({ ...frame, suffixed: true }).suffixed).toBe(true);
  });

  it("refuses an absolute folder, an extra key and a non-uuid request id", () => {
    expect(DeviceToServerFrame.safeParse({ ...frame, folder: "/Users/x/OCW Projects/a" }).success).toBe(
      false,
    );
    expect(DeviceToServerFrame.safeParse({ ...frame, path: "/Users/x" }).success).toBe(false);
    expect(DeviceToServerFrame.safeParse({ ...frame, requestId: "abc" }).success).toBe(false);
    expect(DeviceToServerFrame.safeParse({ ...frame, suffixed: undefined }).success).toBe(false);
  });

  it("device error codes are a subset of the creation error codes", () => {
    for (const code of ProjectCreateErrorCode.options) {
      expect(WorkProjectCreationError.safeParse(code).success, code).toBe(true);
    }
    expect(ProjectCreateErrorCode.options).toContain("clone_auth_required");
    expect(ProjectCreateErrorCode.safeParse("runtime_too_old").success).toBe(false);
  });
});

describe("Device.projectCreate and UpdateDeviceRequest.projectCreateEnabled (R1)", () => {
  const device = {
    id: uuid(2),
    ownerUserId: uuid(3),
    ownerName: "Ana",
    name: "Company server",
    platform: "linux",
    status: "online",
    shared: true,
    fullAccessOptIn: false,
    shareMaxMode: "default",
    lastSeenAt: null,
    runtimes: [],
    daemonVersion: null,
    projectCount: 0,
    revokedAt: null,
    createdAt: "2026-12-08T10:00:00.000Z",
  } as const;

  it("parses without, with null and with the report", () => {
    expect(Device.parse(device).projectCreate).toBeUndefined();
    expect(Device.parse({ ...device, projectCreate: null }).projectCreate).toBeNull();
    const report = { supported: true, rootConfigured: false, enabled: true, clone: false };
    expect(Device.parse({ ...device, projectCreate: report }).projectCreate).toEqual(report);
    expect(Device.safeParse({ ...device, projectCreate: { ...report, enabled: "on" } }).success).toBe(false);
  });

  it("accepts projectCreateEnabled alone and with the existing fields", () => {
    expect(UpdateDeviceRequest.parse({ projectCreateEnabled: false })).toEqual({
      projectCreateEnabled: false,
    });
    const all = { name: "Server", shared: true, shareMaxMode: "default", projectCreateEnabled: true };
    expect(UpdateDeviceRequest.parse(all)).toEqual(all);
    expect(UpdateDeviceRequest.safeParse({ projectCreateEnabled: "yes" }).success).toBe(false);
  });
});

describe("CloneHostEntry and WorkZonePolicy.allowedCloneHosts (D-06)", () => {
  it.each([
    ["github.com", "github.com"],
    ["GIT.Example.com", "git.example.com"],
    ["  gitlab.com ", "gitlab.com"],
    ["*.example.com", "*.example.com"],
    ["git-1.corp.example.org", "git-1.corp.example.org"],
  ])("accepts %j as %j", (entry, normalised) => {
    expect(CloneHostEntry.parse(entry)).toBe(normalised);
  });

  it.each([
    "https://github.com",
    "github.com/acme",
    "github.com:443",
    "10.0.0.1",
    "1.2.3.4",
    "[::1]",
    "::1",
    "localhost",
    "foo.localhost",
    "*",
    "*.com",
    "*.*.example.com",
    "a.*.example.com",
    "-github.com",
    "github-.com",
    "github..com",
    ".github.com",
    "github.com.",
    "git hub.com",
    "",
    `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(62)}.com`,
  ])("refuses %j", (entry) => {
    expect(CloneHostEntry.safeParse(entry).success).toBe(false);
  });

  it("refuses 254 characters", () => {
    const long = `${Array.from({ length: 4 }, () => "a".repeat(62)).join(".")}.abcd`;
    expect(long.length).toBeGreaterThan(253);
    expect(CloneHostEntry.safeParse(long).success).toBe(false);
  });

  it("the policy parses with and without the list, defaulting to the four public Git sites", () => {
    const policy = { ...DEFAULT_WORK_ZONE_POLICY, updatedAt: null } as Record<string, unknown>;
    expect(WorkZonePolicy.parse(policy).allowedCloneHosts).toEqual(DEFAULT_CLONE_HOSTS);
    const older = { ...policy };
    delete older.allowedCloneHosts;
    expect(WorkZonePolicy.parse(older).allowedCloneHosts).toBeUndefined();
    expect(DEFAULT_CLONE_HOSTS).toEqual(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);
    expect(DEFAULT_WORK_ZONE_POLICY.allowedCloneHosts).toEqual(DEFAULT_CLONE_HOSTS);
  });

  it("an update accepts an empty list and refuses 51 entries and duplicates", () => {
    expect(UpdateWorkZonePolicyRequest.parse({ allowedCloneHosts: [] })).toEqual({ allowedCloneHosts: [] });
    const many = Array.from({ length: 51 }, (_, i) => `git${i}.example.com`);
    expect(UpdateWorkZonePolicyRequest.safeParse({ allowedCloneHosts: many }).success).toBe(false);
    expect(UpdateWorkZonePolicyRequest.safeParse({ allowedCloneHosts: many.slice(0, 50) }).success).toBe(
      true,
    );
    const dup = { allowedCloneHosts: ["github.com", "GitHub.com"] };
    expect(UpdateWorkZonePolicyRequest.safeParse(dup).success).toBe(false);
  });

  it("the project.create payload checks its allowed hosts with the same grammar", () => {
    const payload = {
      unitId: uuid(1),
      teamName: "Marketing",
      name: "Site",
      slug: "site",
      source: { kind: "clone", url: "https://github.com/acme/site", allowedHosts: ["10.0.0.1"] },
      deadlineMs: 60_000,
    };
    expect(ProjectCreatePayload.safeParse(payload).success).toBe(false);
  });
});

describe("a folder that already exists (ADR-0128, principle 7)", () => {
  const folder = { id: uuid(20), name: "garden", git: true, project: false };
  const frame = (result: unknown) => ({ type: "folders.list.result", requestId: uuid(21), result });

  it("hello says whether the daemon offers its folders; a value it can't read is never a yes", () => {
    expect(HelloFrame.parse(hello0721).projectFolders).toBeUndefined();
    expect(HelloFrame.parse({ ...hello0721, projectFolders: 1 }).projectFolders).toBe(1);
    expect(HelloFrame.parse({ ...hello0721, projectFolders: "/Users/ana" }).projectFolders).toBeUndefined();
  });

  it("a creation names the folder by the device's reference only", () => {
    const source = (folder: unknown) =>
      ProjectCreatePayload.safeParse({
        unitId: uuid(1),
        teamName: "Marketing",
        name: "Garden",
        slug: "garden",
        deadlineMs: 60_000,
        source: { kind: "folder", folder },
      }).success;
    expect(source(uuid(20))).toBe(true);
    for (const bad of ["/Users/ana/garden", "~/garden", "garden", ""]) expect(source(bad), bad).toBe(false);
  });

  it("asks for one folder's list, or the home folder's", () => {
    expect(CommandKind.options).toContain("folders.list");
    expect(FoldersListPayload.safeParse({ in: null }).success).toBe(true);
    expect(FoldersListPayload.safeParse({ in: uuid(20) }).success).toBe(true);
    expect(FoldersListPayload.safeParse({ in: "/Users/ana" }).success).toBe(false);
    expect(FoldersListPayload.safeParse({}).success).toBe(false);
  });

  it("the answer carries names and references, never a path", () => {
    const list = (over: object) =>
      DeviceToServerFrame.safeParse(frame({ ok: true, folders: [{ ...folder, ...over }], truncated: false }))
        .success;
    expect(list({})).toBe(true);
    expect(list({ name: "Mis cosas (2026)" })).toBe(true);
    for (const name of ["/Users/ana", "a/b", "..", ".", "C:\\x", "a\nb", ""])
      expect(list({ name }), name).toBe(false);
    expect(list({ path: "/Users/ana/garden" })).toBe(false);
    expect(DeviceToServerFrame.safeParse(frame({ ok: false, reason: "denied" })).success).toBe(true);
    expect(DeviceToServerFrame.safeParse(frame({ ok: false, reason: "EPERM: /Users/ana" })).success).toBe(
      false,
    );
  });
});
