import { describe, expect, it } from "vitest";
import {
  CapabilitiesFrame,
  CommandKind,
  DEVICE_PROJECT_CREATE_VERSION,
  DeviceToServerFrame,
  HelloFrame,
  ProjectCreateErrorCode,
  ProjectCreatePayload,
  ProjectCreateResultFrame,
} from "./device-link";
import { WorkProjectCreationError } from "./work-projects";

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
