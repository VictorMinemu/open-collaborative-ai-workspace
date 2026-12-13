import { describe, expect, it } from "vitest";
import {
  DEVICE_SKILLS_VERSION,
  DeviceToServerFrame,
  HelloFrame,
  SessionConfigurePayload,
  SessionSkillsAppliedFrame,
  SessionSkillsField,
  SessionStartPayload,
  SKILLS_PENDING_CODE,
  SKILLS_PENDING_TEXT,
} from "./index";

const BUNDLE = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60";
const SESSION = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61";
const SHA = "ab".repeat(32);

/** A 07.26 hello: no `skills`. */
const hello = {
  type: "hello",
  protocolVersion: 1,
  device: { name: "Mac", platform: "darwin" },
  runtimes: [{ id: "claude-code", installed: true, version: "2.1.290", loggedIn: true }],
} as const;

const start = { projectLocalId: "website", runtime: "claude-code" } as const;
const skills = { bundleId: BUNDLE, sha256: SHA, names: ["supplier-emails", "release-notes"] };

describe("Work Zone skills on the Device Link (07.27 D-23, D-58)", () => {
  it("hello.skills is a positive integer version", () => {
    expect(DEVICE_SKILLS_VERSION).toBe(1);
    expect(HelloFrame.parse({ ...hello, skills: DEVICE_SKILLS_VERSION }).skills).toBe(1);
    expect(HelloFrame.parse(hello).skills).toBeUndefined();
    for (const bad of [0, 1.5, -1, "1"]) {
      expect(HelloFrame.safeParse({ ...hello, skills: bad }).success, String(bad)).toBe(false);
    }
  });

  it("SessionSkillsField is {bundleId, sha256, names ≤ 200} with no path", () => {
    expect(SessionSkillsField.parse(skills)).toEqual(skills);
    expect(SessionSkillsField.parse({ ...skills, names: [] })).toEqual({ ...skills, names: [] });
    const names = Array.from({ length: 200 }, (_, i) => `skill-${i}`);
    expect(SessionSkillsField.safeParse({ ...skills, names }).success).toBe(true);
    expect(SessionSkillsField.safeParse({ ...skills, names: [...names, "skill-200"] }).success).toBe(false);
    // D-58: never a host path, an object key or a URL.
    expect(SessionSkillsField.safeParse({ ...skills, path: "/Users/ana/.claude/skills" }).success).toBe(
      false,
    );
    expect(SessionSkillsField.safeParse({ ...skills, objectKey: "skills/abc" }).success).toBe(false);
    expect(SessionSkillsField.safeParse({ ...skills, url: "https://ocw.example/x" }).success).toBe(false);
    expect(SessionSkillsField.safeParse({ ...skills, sha256: "xyz" }).success).toBe(false);
    expect(SessionSkillsField.safeParse({ ...skills, sha256: "AB".repeat(32) }).success).toBe(false);
    expect(SessionSkillsField.safeParse({ ...skills, names: ["../x"] }).success).toBe(false);
    expect(SessionSkillsField.safeParse({ ...skills, bundleId: "bundle-1" }).success).toBe(false);
    expect(SessionStartPayload.parse({ ...start, skills }).skills).toEqual(skills);
    expect(SessionStartPayload.parse(start).skills).toBeUndefined();
    expect(SessionStartPayload.safeParse({ ...start, skills: { ...skills, path: "/x" } }).success).toBe(
      false,
    );
  });

  it("SessionConfigurePayload.skills null removes every skill", () => {
    const configure = { settings: {}, reason: "access_changed" } as const;
    expect(SessionConfigurePayload.parse({ ...configure, skills: null }).skills).toBeNull();
    expect(SessionConfigurePayload.parse({ ...configure, skills }).skills).toEqual(skills);
    const absent = SessionConfigurePayload.parse(configure);
    expect(absent.skills).toBeUndefined();
    expect("skills" in absent).toBe(false);
    expect(
      SessionConfigurePayload.safeParse({ ...configure, skills: { ...skills, objectKey: "k" } }).success,
    ).toBe(false);
  });

  it("session.skills.applied carries sessionId, bundleId|null and ok", () => {
    const frame = { type: "session.skills.applied", sessionId: SESSION, bundleId: BUNDLE, ok: true };
    expect(SessionSkillsAppliedFrame.parse(frame)).toEqual(frame);
    expect(DeviceToServerFrame.parse(frame)).toEqual(frame);
    const cleared = { ...frame, bundleId: null };
    expect(DeviceToServerFrame.parse(cleared)).toEqual(cleared);
    expect(SessionSkillsAppliedFrame.safeParse({ ...frame, ok: "yes" }).success).toBe(false);
    expect(SessionSkillsAppliedFrame.safeParse({ ...frame, path: "/Users/ana/x" }).success).toBe(false);
    expect(SessionSkillsAppliedFrame.safeParse({ ...frame, error: "EACCES /Users/ana" }).success).toBe(false);
    const { bundleId: _, ...noBundle } = frame;
    expect(SessionSkillsAppliedFrame.safeParse(noBundle).success).toBe(false);
  });

  it("SKILLS_PENDING_CODE is skills_pending and its sentence has no placeholder", () => {
    expect(SKILLS_PENDING_CODE).toBe("skills_pending");
    expect(SKILLS_PENDING_TEXT).toBe("Skills are still loading on this device. Try again in a moment.");
    expect(SKILLS_PENDING_TEXT).not.toMatch(/[{}<>$]/);
  });
});
