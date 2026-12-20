import { expect, it } from "vitest";
import { INVITABLE_ROLES, ROLE_PERMISSIONS } from "../../packages/contracts/src/permissions";
import { artifactRoles, withArtifactResources } from "./artifact-actors";

it("invites a lead who can pair the host without promoting other readers or creating an admin", () => {
  expect(artifactRoles).toEqual({
    owner: "lead",
    alex: "developer",
    reviewer: "developer",
    nonReader: "standard",
  });
  expect(INVITABLE_ROLES.admin).toContain(artifactRoles.owner);
  expect(ROLE_PERMISSIONS[artifactRoles.owner]).toContain("device.pair");
});

it("preserves the original failure while every release still runs in reverse order", async () => {
  const original = new Error("First failed step");
  const attempts: string[] = [];
  await expect(
    withArtifactResources(async (defer) => {
      defer(() => {
        attempts.push("first");
      });
      defer(() => {
        attempts.push("stalled");
        return new Promise<void>(() => {});
      });
      defer(() => {
        attempts.push("last");
        throw new Error("Release failed");
      });
      throw original;
    }, 10),
  ).rejects.toBe(original);
  expect(attempts).toEqual(["last", "stalled", "first"]);
});

it("rejects a successful run if release is the only failure", async () => {
  await expect(
    withArtifactResources(async (defer) => {
      defer(async () => {
        throw new Error("Release failed");
      });
      return true;
    }),
  ).rejects.toThrow("Invalid isolated actor or project");
});

it("returns the original result once all releases succeed", async () => {
  const result = { complete: true };
  const attempts: number[] = [];
  const value = await withArtifactResources(async (defer) => {
    defer(() => {
      attempts.push(1);
    });
    return result;
  });
  expect(value).toBe(result);
  expect(attempts).toEqual([1]);
});
