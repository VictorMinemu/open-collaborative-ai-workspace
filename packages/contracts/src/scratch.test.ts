import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ProjectList, UpdateDeviceRequest } from "./device";
import {
  CommandKind,
  ScratchConvertPayload,
  ScratchConvertResult,
  ScratchCreatePayload,
  ScratchDeletePayload,
  scratchLocalId,
} from "./device-link";
import { CreateWorkSessionRequest, SCRATCH_REFUSAL_CODES, ScratchConvertRequest } from "./work-session";
import { DEFAULT_WORK_ZONE_POLICY, UpdateWorkZonePolicyRequest } from "./work-zone-policy";

const deviceId = randomUUID(),
  scratchId = randomUUID(),
  teamUnitId = randomUUID();
describe("temporary Work Zone folders", () => {
  it("has exactly one start target, always private and without a worktree", () => {
    expect(CreateWorkSessionRequest.parse({ scratch: { deviceId } })).toEqual({
      scratch: { deviceId },
      runtime: "claude-code",
      worktree: false,
    });
    expect(CreateWorkSessionRequest.safeParse({ projectId: randomUUID() }).success).toBe(true);
    for (const extra of [
      { projectId: randomUUID() },
      { deviceId: randomUUID() },
      { worktree: true },
      { visibility: { kind: "project" } },
    ]) {
      expect(CreateWorkSessionRequest.safeParse({ scratch: { deviceId }, ...extra }).success).toBe(false);
    }
    expect(CreateWorkSessionRequest.safeParse({}).success).toBe(false);
    expect(ScratchConvertRequest.parse({ teamUnitId, name: "  Data  ", git: true })).toEqual({
      teamUnitId,
      name: "Data",
      git: true,
    });
    expect(SCRATCH_REFUSAL_CODES).toContain("scratch_disabled");
  });
  it("uses stable ids for folders and strict, path-free commands", () => {
    for (const kind of ["scratch.create", "scratch.convert", "scratch.delete"])
      expect(CommandKind.parse(kind)).toBe(kind);
    for (const schema of [ScratchCreatePayload, ScratchDeletePayload]) {
      expect(schema.parse({ scratchId })).toEqual({ scratchId });
      expect(schema.safeParse({ scratchId: "../test" }).success).toBe(false);
      expect(schema.safeParse({ scratchId, path: "/home" }).success).toBe(false);
    }
    const payload = {
      scratchId,
      projectId: scratchId,
      teamFolder: { unitId: teamUnitId, name: "Product" },
      name: "Retained work",
      slug: "retained-work",
      git: false,
    };
    expect(ScratchConvertPayload.parse(payload)).toEqual(payload);
    expect(ScratchConvertPayload.safeParse({ ...payload, slug: "../test" }).success).toBe(false);
    expect(ScratchConvertResult.parse({ ok: true, threadReset: true })).toEqual({
      ok: true,
      threadReset: true,
    });
    expect(scratchLocalId(scratchId)).toBe("scratch_" + scratchId);
  });
  it("keeps old devices and policies valid and bounds retention", () => {
    expect(ProjectList.parse({ projects: [] })).toEqual({ projects: [] });
    expect(UpdateDeviceRequest.parse({ scratchEnabled: true })).toEqual({ scratchEnabled: true });
    expect(DEFAULT_WORK_ZONE_POLICY.scratchRetentionDays).toBe(14);
    for (const days of [1, 90])
      expect(UpdateWorkZonePolicyRequest.parse({ scratchRetentionDays: days })).toEqual({
        scratchRetentionDays: days,
      });
    for (const days of [0, 91, 12.5])
      expect(UpdateWorkZonePolicyRequest.safeParse({ scratchRetentionDays: days }).success).toBe(false);
  });
});
