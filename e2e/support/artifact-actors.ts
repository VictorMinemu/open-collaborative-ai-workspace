import { randomUUID } from "node:crypto";
import type { APIResponse, Browser } from "@playwright/test";
import { assertArtifactProof } from "./artifact-proof.ts";

// Only the project lead needs an organization role eligible to lead a unit.
export const artifactRoles = {
  owner: "lead",
  alex: "developer",
  reviewer: "developer",
  nonReader: "standard",
} as const;

type Release = () => Promise<void> | void;
export type Defer = (release: Release) => void;
function check(value: unknown): asserts value {
  if (!value) throw Error("Invalid isolated actor or project");
}

// Register each acquisition immediately. A refusal or timeout cannot leave
// earlier independent resources without their own release attempt.
export async function withArtifactResources<T>(
  run: (defer: Defer) => Promise<T>,
  timeout = 35_000,
): Promise<T> {
  const releases: Release[] = [];
  let closing = false;
  const defer: Defer = (release) => {
    check(!closing);
    releases.push(release);
  };
  let result: T;
  let failed = 0;
  try {
    result = await run(defer);
  } finally {
    closing = true;
    for (const release of releases.reverse()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(release),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error()), timeout);
          }),
        ]);
      } catch {
        failed++;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  // Only a successful run can be superseded by a cleanup failure.
  check(failed === 0);
  return result;
}
export async function ok(response: APIResponse) {
  check(response.status() === 200);
  return response.json();
}

export async function artifactActors(
  browser: Browser,
  defer: Defer,
  profile: "desktop" | "compose",
  width: 390 | 1440,
) {
  const proof = assertArtifactProof(profile);
  const origin = process.env.OCW_E2E_BASE_URL;
  check(origin);
  const tag = proof.run.slice(0, 12) + "-" + width;
  const { request, expect } = await import("@playwright/test");
  const { Invitation, MeResponse } = await import("../../packages/contracts/src/identity.ts");
  const context = async () => {
    const api = await request.newContext({
      baseURL: origin,
      extraHTTPHeaders: { origin },
      ignoreHTTPSErrors: false,
      maxRedirects: 0,
      timeout: 10_000,
    });
    defer(() => api.dispose());
    return api;
  };
  const admin = await context();
  await ok(
    await admin.post("/api/auth/sign-in/email", {
      data: { email: process.env.OCW_E2E_ADMIN_EMAIL, password: process.env.OCW_E2E_ADMIN_PASSWORD },
    }),
  );
  const workspace = MeResponse.parse(await ok(await admin.get("/api/v1/me")));
  async function invite(name: string, role: (typeof artifactRoles)[keyof typeof artifactRoles]) {
    const user = { email: name.toLowerCase() + "-" + tag + "@ocw.test", password: randomUUID() };
    const api = await context();
    const invitation = Invitation.parse(
      await ok(await admin.post("/api/v1/invitations", { data: { role, email: user.email } })),
    );
    let accepted: string | undefined;
    defer(async () => {
      if (accepted) await ok(await admin.post("/api/v1/members/" + accepted + "/deactivate", { data: {} }));
      else await ok(await admin.delete("/api/v1/invitations/" + invitation.id));
    });
    check(invitation.email === user.email && invitation.status === "pending" && invitation.role === role);
    const me = MeResponse.parse(
      await ok(
        await api.post("/api/v1/invitations/" + invitation.id + "/accept", {
          data: { name, password: user.password },
        }),
      ),
    );
    check(
      me.organization.id === workspace.organization.id &&
        me.user.email === user.email &&
        me.organization.role === role,
    );
    accepted = me.user.id;
    return { user, api, me };
  }
  async function signInWeb(person: Awaited<ReturnType<typeof invite>>) {
    const context = await browser.newContext({
      baseURL: origin,
      ignoreHTTPSErrors: false,
      viewport: { width, height: width === 390 ? 844 : 900 },
      ...(width === 390 ? { isMobile: true, hasTouch: true } : {}),
    });
    defer(() => context.close());
    const page = await context.newPage();
    await page.goto(origin + "/login?next=/chat");
    const form = page.getByTestId("login-form");
    await form.getByLabel("Email", { exact: true }).fill(person.user.email);
    await form.getByLabel("Password", { exact: true }).fill(person.user.password);
    await form.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}/u, { timeout: 30_000 });
    const me = MeResponse.parse(
      await ok(await context.request.get(origin + "/api/v1/me", { maxRedirects: 0 })),
    );
    check(
      me.user.id === person.me.user.id &&
        me.sessionId !== person.me.sessionId &&
        me.organization.role === person.me.organization.role &&
        me.organization.id === workspace.organization.id,
    );
    return { page, context, me };
  }
  const owner = await invite("Victor", artifactRoles.owner);
  const controller = await invite("Alex", artifactRoles.alex);
  const nonReader = await invite("Morgan", artifactRoles.nonReader);
  check(new Set([workspace, owner.me, controller.me, nonReader.me].map((m) => m.user.id)).size === 4);
  const alex = await signInWeb(controller);
  const approver = await signInWeb(owner);
  check(alex.context !== approver.context && alex.me.sessionId !== approver.me.sessionId);
  return { admin, owner, alex, approver, nonReader, tag, origin };
}

type Team = Awaited<ReturnType<typeof artifactActors>>;
export async function bindArtifactProject(team: Team, deviceId: string, projectId: string, defer: Defer) {
  const { admin, owner, alex, tag } = team;
  const { OrgUnit, UnitMember, PermissionRule } = await import(
    "../../packages/contracts/src/organization.ts"
  );
  const { WorkProjectDetail } = await import("../../packages/contracts/src/work-projects.ts");
  const { WORK_SESSION_GRAINS: G } = await import("../../packages/contracts/src/permissions.ts");
  const { linkRepo, shareDevice } = await import("./work-zone-projects.ts");
  const department = OrgUnit.parse(
    await ok(
      await admin.post("/api/v1/units", {
        data: { kind: "department", name: "Rehearsal " + tag, parentId: null },
      }),
    ),
  );
  defer(async () => {
    await ok(await admin.delete("/api/v1/units/" + department.id));
  });
  const project = WorkProjectDetail.parse(
    await ok(
      await admin.post("/api/v1/work-projects", { data: { name: "Notes " + tag, parentId: department.id } }),
    ),
  );
  defer(async () => {
    await ok(await admin.delete("/api/v1/units/" + project.id));
  });
  for (const [userId, role] of [
    [owner.me.user.id, "lead"],
    [alex.me.user.id, "member"],
  ] as const) {
    const member = UnitMember.parse(
      await ok(await admin.post("/api/v1/units/" + project.id + "/members", { data: { userId, role } })),
    );
    check(member.userId === userId && member.role === role);
  }
  await linkRepo(owner.api, project.id, projectId);
  defer(async () => {
    await ok(await admin.delete("/api/v1/work-projects/" + project.id + "/repos/" + projectId));
  });
  await shareDevice(owner.api, deviceId, alex.me.user.id, "default");
  defer(async () => {
    await ok(await owner.api.delete("/api/v1/devices/" + deviceId + "/grants/user/" + alex.me.user.id));
  });
  for (const [subjectId, permission] of [
    [owner.me.user.id, G.APPROVE],
    [owner.me.user.id, G.FULL_CONTROL],
    [alex.me.user.id, G.QUEUE],
    [alex.me.user.id, G.FILES_VIEW],
  ] as const) {
    const data = { effect: "allow", permission, subjectKind: "user", subjectId, scopeUnitId: project.id };
    const saved = PermissionRule.parse(await ok(await admin.post("/api/v1/permission-rules", { data })));
    const id = saved.id;
    defer(async () => {
      await ok(await admin.delete("/api/v1/permission-rules/" + id));
    });
    check(
      saved.subjectId === subjectId &&
        saved.scopeUnitId === project.id &&
        saved.permission === permission &&
        saved.effect === "allow",
    );
  }
  return project.id;
}

// A private stack has two serial viewport projects. Archived slugs remain
// reserved, so keep the setup administrator's channel for the second width
// and remove every temporary member before the first width gives up its lease.
export async function backendForArtifacts(team: Team, defer: Defer) {
  const proof = assertArtifactProof("compose");
  const { createHash } = await import("node:crypto");
  const { ChannelList, ChannelSummary, ChannelMemberList } = await import(
    "../../packages/contracts/src/chat.ts"
  );
  const { MeResponse } = await import("../../packages/contracts/src/identity.ts");
  const { admin, owner, alex, nonReader } = team;
  const actor = MeResponse.parse(await ok(await admin.get("/api/v1/me")));
  const topic = "Rehearsal " + createHash("sha256").update(proof.run).digest("hex").slice(0, 16);
  const path = "/api/v1/channels";
  const available = ChannelList.parse(await ok(await admin.get(path))).channels.filter(
    (c) => c.slug === "backend",
  );
  check(available.length <= 1);
  const room =
    available[0] ??
    ChannelSummary.parse(
      await ok(
        await admin.post(path, {
          data: { name: "backend", visibility: "private", topic },
        }),
      ),
    );
  check(room.topic === topic && room.createdBy === actor.user.id && room.isMember && !room.archivedAt);
  check(room.name === "backend" && room.slug === "backend" && room.visibility === "private");
  check(room.organizationId === owner.me.organization.id && room.memberCount === 1);
  const members = path + "/" + room.id + "/members";
  if (available.length)
    defer(async () => {
      const archived = ChannelSummary.parse(await ok(await admin.post(path + "/" + room.id + "/archive")));
      check(archived.id === room.id && archived.archivedAt);
    });
  for (const id of [owner.me.user.id, alex.me.user.id, nonReader.me.user.id]) {
    const response = await ok(await admin.post(members, { data: { kind: "user", id } }));
    defer(async () => {
      const remaining = ChannelMemberList.parse(await ok(await admin.delete(members + "/user/" + id)));
      check(!remaining.members.some((member) => member.id === id));
    });
    check(
      ChannelMemberList.parse(response).members.some((member) => member.id === id && member.kind === "user"),
    );
  }
  const recipient = ChannelSummary.parse(await ok(await nonReader.api.get(path + "/" + room.id)));
  check(recipient.id === room.id && recipient.isMember && recipient.memberCount === 4);
  return room.id;
}
