import { type APIRequestContext, expect } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import type { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";

/** A rule for someone who acts on other people's messages: one's own need none (ADR-0172). Keep its id for teardown. */
export async function grantPromptAction(
  admin: APIRequestContext,
  subjectId: string,
  permission: typeof G.QUEUE | typeof G.STEER,
): Promise<string> {
  return grantSessionAction(admin, subjectId, permission);
}

/** Apply the same named rule a user would grant through Settings, and track it for cleanup. */
export async function grantSessionAction(
  admin: APIRequestContext,
  actor: string | { agentId: string },
  permission: (typeof G)[keyof typeof G],
): Promise<string> {
  const subject =
    typeof actor === "string"
      ? { subjectKind: "user", subjectId: actor }
      : { subjectKind: "agent", subjectId: actor.agentId };
  const data = { ...subject, scopeUnitId: null, permission, effect: "allow" };
  const response = await admin.post("/api/v1/permission-rules", { data });
  expect(response.status(), "individual Work Zone permission").toBe(200);
  const rule = await response.json();
  expect(rule).toMatchObject(data);
  return Id.parse(rule.id);
}
