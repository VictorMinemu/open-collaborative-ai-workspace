import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { PrivateAction, PrivatePurpose, privateAction } from "./private-action";

const extensions = [
  "delegation.rule",
  "delegation.confirm",
  "adaptive.enroll",
  "adaptive.activate",
  "public_files.policy",
] as const;
it("reserves revision-bound organization purposes without relaxing confirmation", async () => {
  const id = randomUUID();
  for (const name of extensions) {
    expect(PrivatePurpose.parse(name)).toBe(name);
    const action = await privateAction(name, id, 1, { choice: "review" });
    expect(PrivateAction.safeParse({ ...action, targetId: null }).success).toBe(false);
    expect(PrivateAction.safeParse({ ...action, revision: 0 }).success).toBe(false);
    expect(PrivateAction.safeParse({ ...action, secret: "unexpected" }).success).toBe(false);
    expect(action.selectionHash).not.toBe(
      (await privateAction(name, id, 1, { choice: "ignore" })).selectionHash,
    );
  }
});
