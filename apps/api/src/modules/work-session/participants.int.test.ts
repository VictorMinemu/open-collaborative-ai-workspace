import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  type Permission,
  WorkSessionDetail,
  WorkSessionList,
  WorkSessionTemplate,
  WorkspaceMcpGrant,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { fixtureMcp } from "../../testing-workspace-mcp";
import {
  CLAUDE_CATALOG,
  connectWithProject,
  createBotProfile,
  createTeamProject,
  grantBotConsent,
  grantWorkHost,
  invite,
  linkRepo,
  pairDevice,
  settled,
  shareDevice,
  startSession,
} from "../../testing-workzone";
import { mcpConversationSource } from "../chat";
import { createPermissionService, type PermissionService } from "../organization";
import { loadBotProfile, profileStatus } from "./bot-profile";
import { sessionFacts, sessionFactsForSessions, sessionFactsForUsers } from "./facts";
import { WorkSessionService } from "./service";
import * as viewerFields from "./viewer-fields";

type Person = Awaited<ReturnType<typeof invite>>;
let stack: TestStack;
let su: pg.Client;
let perms: PermissionService;
let admin: Person;
let host: Person;
let author: Person;
let peer: Person;
let outsider: Person;
let other: Person;
let org: string;
let orgB: string;
let device: FakeDevice;
let deviceId: string;
let repo: string;
let project: string;

const path = (id: string) => `/api/v1/work-sessions/${id}`;
const endpoint = (id: string, userId: string) => `${path(id)}/participants/${userId}/template`;
const assign = (
  actor: Person,
  id: string,
  target: Person,
  template: WorkSessionTemplate,
  expectedRevision: number,
) => actor.client.request("PUT", endpoint(id, target.userId), { template, expectedRevision });
const detail = async (actor: Person, id: string) => {
  const result = await actor.client.request("GET", path(id));
  expect(result.status).toBe(200);
  return WorkSessionDetail.parse(result.body);
};
const listed = async (actor: Person, id: string) => {
  const result = await actor.client.request("GET", "/api/v1/work-sessions");
  expect(result.status).toBe(200);
  return WorkSessionList.parse(result.body).sessions.find((s) => s.id === id);
};
const asTenant = <T>(actor: Person, run: (tx: Tx) => Promise<T>, organizationId = org) =>
  stack.built.core.db.withTenant({ organizationId, userId: actor.userId }, run);
const ref = (id: string) => ({ id, createdBy: author.userId, deviceId });
const start = () => startSession(author.client, device, repo, { visibility: { kind: "project" } });

async function rule(userId: string, permission: string, effect: "allow" | "deny" = "allow") {
  const saved = await admin.client.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: userId,
    permission,
    effect,
    scopeUnitId: project,
  });
  expect(saved.status, permission).toBe(200);
  return saved.body!.id as string;
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  perms = createPermissionService(stack.built.core);
  const client = new TestClient(stack.baseUrl);
  const setup = await client.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Manager",
    email: "manager@example.test",
    password: "local-test-password",
    orgName: "Participants",
  });
  expect(setup.status).toBe(200);
  org = (setup.body!.organization as { id: string }).id;
  admin = { client, userId: (setup.body!.user as { id: string }).id };
  const person = (name: string) => invite(stack, client, `${name}@example.test`, name, "developer");
  host = await person("Host");
  author = await person("Author");
  peer = await person("Peer");
  outsider = await person("Excluded");
  other = await person("Elsewhere");
  orgB = await moveToNewOrganization(su, other.userId, "admin");
  ({ unitId: project } = await createTeamProject(stack, client, {
    name: "Roles",
    members: [{ userId: author.userId }, { userId: peer.userId }],
  }));
  const paired = await pairDevice(stack, host.client, "Service");
  deviceId = paired.deviceId;
  ({ device, projectId: repo } = await connectWithProject(
    stack,
    host.client,
    paired.token,
    { localId: "lp_roles", name: "Roles" },
    { host: "service", workspaceMcp: fixtureMcp },
  ));
  device.send({
    type: "capabilities",
    catalogs: [CLAUDE_CATALOG],
    fullAccessOptIn: false,
    workspaceMcp: fixtureMcp,
  });
  await eventually(
    async () =>
      (await su.query("select host_kind from app.devices where id=$1", [deviceId])).rows[0]?.host_kind ===
      "service",
  );
  await linkRepo(stack, {
    organizationId: org,
    unitId: project,
    projectId: repo,
    deviceId,
    linkedBy: admin.userId,
  });
  for (const person of [author, peer]) await shareDevice(host.client, deviceId, person.userId);
  await grantWorkHost(stack, host.client, {
    deviceId,
    projectId: repo,
    runtime: "claude-code",
    maxMode: "default",
  });
  await rule(admin.userId, G.FULL_CONTROL);
}, 180_000);

afterAll(async () => {
  try {
    await device?.close().catch(() => {});
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

it("a persisted Viewer keeps read and loses controls in detail, list and batched decisions", async () => {
  const id = await start();
  const before = await detail(author, id);
  expect(before.viewerCan).toContain(G.PROMPT);
  expect((await listed(author, id))?.canRename).toBe(true);
  expect((await assign(author, id, author, "owner", 0)).status).toBe(403);
  expect((await assign(peer, id, author, "viewer", 0)).status).toBe(403);
  expect((await assign(admin, id, host, "viewer", 0)).status).toBe(403);
  expect((await assign(admin, id, admin, "owner", 0)).status).toBe(403);
  expect((await assign(admin, id, outsider, "owner", 0)).status).toBe(404);
  expect((await assign(admin, id, other, "owner", 0)).status).toBe(404);
  const foreign = await assign(other, id, author, "viewer", 0);
  expect(foreign.status).toBe(404);
  expect(foreign.body).toEqual((await assign(other, randomUUID(), author, "viewer", 0)).body);
  expect(
    (
      await admin.client.request("PUT", endpoint(id, author.userId), {
        template: "viewer",
        expectedRevision: 0,
        principalKind: "user",
      })
    ).status,
  ).toBe(400);
  const changed = await assign(admin, id, author, "viewer", 0);
  expect(changed.status).toBe(200);
  expect(changed.body).toEqual({ sessionId: id, userId: author.userId, template: "viewer", revision: 1 });
  expect((await detail(author, id)).viewerCan).not.toContain(G.PROMPT);
  expect((await detail(peer, id)).viewerCan).toContain(G.PROMPT);
  expect((await listed(author, id))?.canRename).toBe(false);
  expect((await author.client.request("POST", `${path(id)}/prompts`, { body: "Queued work" })).status).toBe(
    403,
  );
  await asTenant(author, async (tx) => {
    const row = ref(id);
    const single = await sessionFacts(tx, author.userId, row, undefined, { sessionTemplate: "owner" });
    const users = await sessionFactsForUsers(tx, row, [author.userId, peer.userId]);
    const sessions = await sessionFactsForSessions(tx, [row], [author.userId, peer.userId]);
    const svc = stack.built.deviceHub.sessionHandler;
    if (!(svc instanceof WorkSessionService)) throw new Error("Missing session service");
    const item = (await svc.readableSessions(tx, author.userId)).find((r) => r.dto.id === id);
    for (const facts of [
      single,
      users.get(author.userId),
      sessions.get(id)?.get(author.userId),
      item?.facts,
    ]) {
      expect(facts?.sessionTemplate).toBe("viewer");
      expect(facts?.sessionId).toBe(id);
      const principal = { kind: "user", userId: author.userId } as const;
      expect((await perms.decide(tx, principal, G.VIEW, facts)).allowed).toBe(true);
      expect((await perms.decide(tx, principal, G.PROMPT, facts)).allowed).toBe(false);
    }
    expect(users.get(peer.userId)?.sessionTemplate).toBeUndefined();
  });
  // After a narrowing, recipient decisions cannot depend on whether the initiating user can still see a row.
  await asTenant(outsider, async (tx) => {
    const users = await sessionFactsForUsers(tx, ref(id), [author.userId]);
    expect(users.get(author.userId)?.sessionTemplate).toBe("viewer");
  });
  await asTenant(
    other,
    async (tx) => {
      const foreign = await sessionFacts(tx, author.userId, ref(id));
      expect(foreign.state.has("session_missing")).toBe(true);
      expect(foreign.sessionTemplate).toBeUndefined();
    },
    orgB,
  );
  const audit = await su.query(
    `select actor_id,user_id,organization_id,device_id,session_id,resource_id,
    result,metadata,occurred_at is not null as timed from app.audit_events where action='work_session.participant_template_changed'
    and session_id=$1 and result='success'`,
    [id],
  );
  expect(audit.rows).toEqual([
    {
      actor_id: admin.userId,
      user_id: author.userId,
      organization_id: org,
      device_id: deviceId,
      session_id: id,
      resource_id: id,
      result: "success",
      metadata: { revision: 1 },
      timed: true,
    },
  ]);
});

it("requires visibility and an exact independent grant and accepts only one witnessed successor", async () => {
  const id = await start();
  const changes = async () =>
    (
      await su.query(
        `select template,revision,retired_at is not null as retired,assigned_by
    from app.work_session_participants where work_session_id=$1 order by revision`,
        [id],
      )
    ).rows;
  expect((await assign(author, id, peer, "viewer", 0)).status).toBe(403);
  const grant = await rule(author.userId, G.FULL_CONTROL);
  try {
    expect((await assign(author, id, author, "owner", 0)).status).toBe(403);
    expect((await assign(author, id, peer, "reviewer", 0)).status).toBe(200);
    expect((await assign(admin, id, peer, "owner", 0)).status).toBe(409);
    const decisions = await Promise.all([
      assign(admin, id, peer, "owner", 1),
      assign(admin, id, peer, "viewer", 1),
    ]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);
    const accepted = decisions.find((r) => r.status === 200)!.body;
    expect(await changes()).toEqual([
      { template: "reviewer", revision: 1, retired: true, assigned_by: author.userId },
      { template: accepted!.template, revision: 2, retired: false, assigned_by: admin.userId },
    ]);
    expect((await admin.client.request("DELETE", endpoint(id, peer.userId))).status).toBe(404);
    const stale = await assign(author, id, peer, "viewer", 1);
    expect(stale.status).toBe(409);
    expect(stale.body?.error).toMatchObject({ code: "participant_changed", details: { currentRevision: 2 } });
    expect(await changes()).toHaveLength(2);
    expect((await assign(admin, id, author, "viewer", 0)).status).toBe(200);
    expect((await assign(author, id, peer, "owner", 2)).status).toBe(403);
  } finally {
    expect((await admin.client.request("DELETE", `/api/v1/permission-rules/${grant}`)).status).toBe(200);
  }
});

it("never turns an Owner ceiling into a grant and hides people when independent read is removed", async () => {
  const id = await start();
  expect((await assign(admin, id, peer, "owner", 0)).status).toBe(200);
  const still = (await detail(peer, id)).viewerCan;
  expect(still).not.toContain("work_session.visibility");
  expect(still).not.toContain(G.FULL_CONTROL);
  expect((await assign(peer, id, author, "viewer", 0)).status).toBe(403);
  const denied = await rule(peer.userId, G.VIEW, "deny");
  try {
    expect((await peer.client.request("GET", path(id))).status).toBe(404);
    // A named read denial on the member's own unit also closes the Work Zone list pre-handler.
    const hidden = await peer.client.request("GET", "/api/v1/work-sessions");
    expect(hidden.status).toBe(403);
    expect(hidden.body).not.toHaveProperty("sessions");
    expect(JSON.stringify(hidden.body)).not.toContain(id);
    expect((await assign(admin, id, peer, "viewer", 1)).status).toBe(404);
    expect((await assign(peer, id, author, "owner", 0)).status).toBe(404);
  } finally {
    expect((await admin.client.request("DELETE", `/api/v1/permission-rules/${denied}`)).status).toBe(200);
  }
});

interface Frame {
  op: string;
  type?: string;
  topic?: string;
  data?: Record<string, unknown>;
}

async function watch(actor: Person, id: string) {
  const topic = `user:${actor.userId}`;
  const socket = new WebSocket(
    `${stack.baseUrl.replace("http", "ws")}/ws`,
    [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${await actor.client.token()}`],
    { headers: { origin: WEB_ORIGIN } },
  );
  const frames: Frame[] = [];
  socket.on("message", (message) => frames.push(JSON.parse(String(message)) as Frame));
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    for (const channel of [topic, `ws:${id}`]) {
      socket.send(JSON.stringify({ op: "sub", topic: channel }));
      await eventually(async () => frames.some((f) => f.op === "subscribed" && f.topic === channel));
    }
  } catch (error) {
    socket.close();
    throw error;
  }
  const updates = (channel: string) =>
    frames.filter((f) => f.type === "work_session.updated" && f.topic === channel && f.data?.id === id);
  return {
    close: () => socket.close(),
    clear: () => {
      frames.length = 0;
    },
    shared: () => updates(`ws:${id}`),
    own: () => updates(topic),
    frames,
  };
}

// Expected action sets are independent of the server's role implementation.
const allowedActions = {
  owner: [
    G.VIEW,
    G.COMMENT,
    G.PROMPT,
    G.STEER,
    G.QUEUE,
    G.REORDER_QUEUE,
    G.CANCEL,
    G.APPROVE,
    G.FILES_VIEW,
    G.FILES_REQUEST,
    G.FILES_DOWNLOAD,
    G.FILES_SHARE,
    G.DIFF_VIEW,
    G.TERMINAL_VIEW,
    G.FULL_CONTROL,
  ],
  collaborator: [
    G.VIEW,
    G.COMMENT,
    G.PROMPT,
    G.STEER,
    G.QUEUE,
    G.FILES_VIEW,
    G.FILES_REQUEST,
    G.FILES_DOWNLOAD,
    G.DIFF_VIEW,
  ],
  reviewer: [G.VIEW, G.COMMENT, G.FILES_VIEW, G.DIFF_VIEW],
  viewer: [G.VIEW],
} satisfies Record<WorkSessionTemplate, Permission[]>;

const actions = Object.values(G);
const projectControls = (rights: readonly Permission[] | undefined) =>
  actions.filter((permission) => rights?.includes(permission));

it("assignment survives owner transfer and role revocation", async () => {
  const id = await start();
  const move = `${path(id)}/assign`;
  const change = `${path(id)}/visibility`;
  const epoch = async () =>
    (
      await su.query<{ proxy_epoch: string | null }>(
        "select proxy_epoch from app.work_sessions where id=$1",
        [id],
      )
    ).rows[0]?.proxy_epoch;
  const before = await epoch();
  expect(before).toBeNull();
  expect((await assign(admin, id, peer, "viewer", 0)).status).toBe(200);
  expect((await detail(peer, id)).assign?.allowed).toBe(false);
  expect((await peer.client.request("POST", move)).status).toBe(403);
  expect((await assign(admin, id, peer, "collaborator", 1)).status).toBe(200);
  expect((await detail(peer, id)).assign?.allowed).toBe(true);
  expect((await assign(admin, id, author, "viewer", 0)).status).toBe(200);
  expect(await epoch()).toBe(before);
  const result = await peer.client.request("POST", move);
  expect(result.status).toBe(200);
  const next = await epoch();
  expect(next).toBeTruthy();
  expect(next).not.toBe(before);
  const moved = await detail(peer, id);
  expect(moved.session.createdBy).toBe(peer.userId);
  expect(moved.viewerCan).toContain(G.PROMPT);
  expect(moved.viewerCan).not.toContain("work_session.visibility");
  expect(moved.session.canRename).toBe(false);
  expect((await detail(author, id)).viewerCan).not.toContain(G.PROMPT);
  expect((await peer.client.request("PUT", change, { kind: "owner" })).status).toBe(403);
  expect((await author.client.request("PUT", change, { kind: "owner" })).status).toBe(403);
  expect((await admin.client.request("PUT", change, { kind: "owner" })).status).toBe(200);
  expect((await author.client.request("GET", path(id))).status).toBe(404);
  expect((await assign(admin, id, author, "owner", 1)).status).toBe(404);
  expect((await admin.client.request("PUT", change, { kind: "project" })).status).toBe(200);
  expect((await detail(author, id)).viewerCan).not.toContain(G.PROMPT);
  const revoked = await rule(peer.userId, G.PROMPT, "deny");
  try {
    const view = await detail(peer, id);
    expect(view.viewerCan).toContain(G.VIEW);
    expect(view.viewerCan).not.toContain(G.PROMPT);
    expect((await listed(peer, id))?.viewerCan).not.toContain(G.PROMPT);
    expect((await peer.client.request("POST", `${path(id)}/prompts`, { body: "Still waiting" })).status).toBe(
      403,
    );
    expect((await detail(host, id)).viewerCan).toContain(G.APPROVE);
    expect((await detail(admin, id)).viewerCan).toContain("work_session.visibility");
    const audit = await su.query(
      "select actor_id from app.audit_events where action='work_session.viewed_as_admin' and session_id=$1 and actor_id=$2",
      [id, admin.userId],
    );
    expect(audit.rowCount).toBeGreaterThan(0);
    expect(await epoch()).toBe(next);
  } finally {
    expect((await admin.client.request("DELETE", `/api/v1/permission-rules/${revoked}`)).status).toBe(200);
  }
});

it("projects all sixty decisions to the intended reader and keeps shared updates neutral", async () => {
  const id = await start();
  const controls: string[] = [];
  const watchers: Array<Awaited<ReturnType<typeof watch>>> = [];
  try {
    const exact = new Map<Permission, string>();
    for (const action of actions) {
      // The member already holds the ordinary role and creator permissions.
      if (action === G.VIEW || action === G.APPROVE || action === G.PROMPT) continue;
      const grant = await rule(author.userId, action);
      exact.set(action, grant);
      controls.push(grant);
    }
    expect((await assign(admin, id, peer, "viewer", 0)).status).toBe(200);
    await settled(stack, org);
    const mine = await watch(author, id);
    watchers.push(mine);
    const theirs = await watch(peer, id);
    watchers.push(theirs);
    expect((await listed(author, id))?.viewerCan).toBeUndefined();
    let revision = 0;
    const fileId = randomUUID();
    for (const template of WorkSessionTemplate.options) {
      mine.clear();
      theirs.clear();
      expect((await assign(admin, id, author, template, revision++)).status).toBe(200);
      await settled(stack, org);
      const admitted: Permission[] = allowedActions[template];
      // Session-wide hints have no file target. Download requires an independent exact decision on one file.
      const generic: readonly Permission[] = admitted.filter((right) => right !== G.FILES_DOWNLOAD);
      const opened = await detail(author, id);
      const item = await listed(author, id);
      expect(projectControls(opened.viewerCan), template).toEqual(generic);
      expect(item?.viewerCan, template).toEqual(generic);
      expect(opened.session.viewerCan, template).toEqual(generic);
      expect(opened.session.canRename).toBe(template === "owner");
      expect(item?.canArchive).toBe(template === "owner");
      await asTenant(author, async (tx) => {
        const row = ref(id);
        const request = await sessionFacts(tx, author.userId, row, undefined, {
          fileId,
          sessionFile: {
            sessionId: id,
            fileId,
            activeMember: true,
            principalKind: "user",
            principalId: author.userId,
            access: "owner",
            downloadRuleId: exact.get(G.FILES_DOWNLOAD) ?? null,
          },
        });
        const members = [author.userId, peer.userId];
        const decider = await perms.usersDecider(tx, members);
        const batched = (await sessionFactsForSessions(tx, [row], members)).get(id)!;
        const single = await sessionFactsForUsers(tx, row, members);
        for (const action of actions) {
          const who = { kind: "user", userId: author.userId } as const;
          expect((await perms.decide(tx, who, action, request)).allowed, action).toBe(
            admitted.includes(action),
          );
          for (const decision of [batched, single]) {
            const allowed = decider.allowed(members, action, (uid) => decision.get(uid)!);
            expect(allowed.includes(author.userId), action).toBe(generic.includes(action));
            expect(allowed.includes(peer.userId), action).toBe(action === G.VIEW);
          }
        }
      });
      for (const reader of watchers) {
        await eventually(async () => reader.shared().length > 0 && reader.own().length > 0);
        for (const frame of reader.own()) {
          expect(frame.data?.viewerCan).toEqual(reader === mine ? generic : [G.VIEW]);
          expect(frame.data).not.toHaveProperty("sessionTemplate");
        }
        for (const frame of reader.shared()) {
          for (const key of [
            "viewerCan",
            "sessionTemplate",
            "canArchive",
            "canRename",
            "attention",
            "teamProject",
          ]) {
            expect(frame.data).not.toHaveProperty(key);
          }
        }
      }
    }
    const stored = await su.query(
      "select payload from app.stream_events where stream_id=$1 and type='work_session.updated'",
      [`ws:${id}`],
    );
    expect(stored.rows.length).toBeGreaterThanOrEqual(4);
    for (const { payload } of stored.rows) expect(payload).not.toHaveProperty("viewerCan");
  } finally {
    for (const reader of watchers) reader.close();
    for (const grant of controls)
      expect((await admin.client.request("DELETE", `/api/v1/permission-rules/${grant}`)).status).toBe(200);
  }
}, 120_000);

it.each(["same", "separate"] as const)(
  "discards a prepared private projection when a restriction commits on a %s service before delivery",
  async (publisher) => {
    const id = await start();
    expect((await assign(admin, id, author, "owner", 0)).status).toBe(200);
    await settled(stack, org);
    const reader = await watch(author, id);
    const release = Promise.withResolvers<void>();
    const { core, deviceHub } = stack.built;
    const service =
      publisher === "same"
        ? deviceHub.sessionHandler
        : new WorkSessionService({
            db: core.db,
            realtime: core.realtime,
            audit: core.audit,
            hub: deviceHub,
            log: core.log,
            perms,
          });
    if (!(service instanceof WorkSessionService)) throw new Error("Missing session service");
    const live = viewerFields.loadViewerFieldsForRecipients;
    let prepared = false;
    const barrier = vi
      .spyOn(viewerFields, "loadViewerFieldsForRecipients")
      .mockImplementationOnce(async (...args) => {
        const fields = await live(...args);
        prepared = fields.get(id)?.get(author.userId)?.canRename === true;
        await release.promise;
        return fields;
      });
    try {
      await asTenant(admin, (tx) => service.emitSession(tx, id));
      await eventually(async () => prepared);
      expect((await assign(admin, id, author, "viewer", 1)).status).toBe(200);
      release.resolve();
      await settled(stack, org);
      await service.settled(org);
      // A second post-barrier read from the publisher orders the assertion after all its earlier frames.
      await asTenant(admin, (tx) => service.emitSession(tx, id));
      await service.settled(org);
      await eventually(
        async () => reader.own().filter((frame) => frame.data?.canRename === false).length >= 2,
      );
      for (const frame of reader.own()) expect(frame.data?.canRename).toBe(false);
    } finally {
      release.resolve();
      barrier.mockRestore();
      if (publisher === "separate") await service.close();
      reader.close();
    }
  },
);

it("keeps the sponsor's real restriction on an active bot session", async () => {
  const created = await author.client.request("POST", "/api/v1/agents/personal", { name: "Scout" });
  expect(created.status).toBe(200);
  const agentId = (created.body!.agent as { id: string }).id;
  await createBotProfile(author.client, agentId, {
    deviceId,
    projectIds: [repo],
    runtime: "claude-code",
    defaultModel: "opus",
    allowedModels: [],
    defaultEffort: null,
    allowedEfforts: [],
    defaultContextWindow: null,
    allowedContextWindows: [],
    fastMode: "off",
    defaultMode: "default",
    maxMode: "default",
    worktree: true,
    maxConcurrent: 5,
    promptsPerHour: 50,
    wakesPerSessionDay: 10,
    actOnOutsideContent: false,
  });
  await grantBotConsent(host.client, deviceId, agentId, { allowFullAccess: false });
  const id = await asTenant(author, async (tx) => {
    const profile = await loadBotProfile(tx, agentId);
    if (!profile) throw new Error("Missing test profile");
    const status = await profileStatus(tx, perms, profile);
    if (!status.active) throw new Error("Inactive test profile");
    const result = await stack.built.workSession.start(
      tx,
      { userId: author.userId, organizationId: org, clientKind: null },
      { projectId: repo, deviceId, runtime: "claude-code", permissionMode: "default" },
      { agent: { layer: status.layer } },
    );
    if (!result.ok) throw new Error("Bot start refused");
    return result.session.id;
  });
  const command = await device.command("session.start", id);
  device.ack(command.id);
  device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => (await detail(author, id)).session.status === "idle");
  expect((await assign(admin, id, author, "viewer", 0)).status).toBe(200);
  expect((await detail(author, id)).viewerCan).not.toContain(G.PROMPT);
  await asTenant(author, async (tx) => {
    const profile = await loadBotProfile(tx, agentId);
    if (!profile) throw new Error("Missing test profile");
    expect((await profileStatus(tx, perms, profile)).active).toBe(true);
    const person = await sessionFacts(tx, author.userId, ref(id));
    expect(person.sessionTemplate).toBe("viewer");
    const agent = await sessionFacts(tx, author.userId, ref(id), undefined, { agentId });
    expect(agent.sessionTemplate).toBeUndefined();
    expect(
      (
        await perms.decide(
          tx,
          { kind: "agent", agentId, onBehalfOfUserId: author.userId },
          G.PROMPT,
          agent,
          person,
        )
      ).allowed,
    ).toBe(false);
  });
  // There is no agent assignment input on the member route. Seed a provisioned test
  // agent with its own ceiling to verify the two stable principals stay distinct.
  await su.query("update app.agents set status='ready' where organization_id=$1 and id=$2", [org, agentId]);
  await su.query(
    `insert into app.work_session_participants
      (organization_id,work_session_id,principal_kind,principal_id,template,assigned_by,revision)
     values ($1,$2,'agent',$3,'reviewer',$4,1)`,
    [org, id, agentId, admin.userId],
  );
  await asTenant(author, async (tx) => {
    const person = await sessionFacts(tx, author.userId, ref(id));
    const bot = await sessionFacts(tx, author.userId, ref(id), undefined, { agentId });
    expect(bot.sessionTemplate).toBe("reviewer");
    expect(person.sessionTemplate).toBe("viewer");
    const batch = await sessionFactsForUsers(tx, ref(id), [author.userId]);
    expect(batch.get(author.userId)?.sessionTemplate).toBe("viewer");
  });
});

it("retains the departed creator limit and a private source's independent audience", async () => {
  const first = await start();
  expect((await assign(admin, first, author, "owner", 0)).status).toBe(200);
  const projectMembers = `/api/v1/units/${project}/members`;
  expect((await admin.client.request("DELETE", `${projectMembers}/${author.userId}`)).status).toBe(200);
  try {
    const left = await detail(author, first);
    expect(left.viewerState).toBe("left_project");
    expect(left.viewerCan).not.toContain(G.PROMPT);
    expect(left.viewerCan).not.toContain("work_session.visibility");
    expect((await listed(author, first))?.canRename).toBe(false);
  } finally {
    expect(
      (await admin.client.request("POST", projectMembers, { userId: author.userId, role: "member" })).status,
    ).toBe(200);
  }

  const id = await start();
  expect((await assign(admin, id, peer, "owner", 0)).status).toBe(200);
  const channel = await admin.client.request("POST", "/api/v1/channels", {
    name: "source-readers",
    visibility: "private",
  });
  expect(channel.status).toBe(200);
  const channelId = channel.body!.id as string;
  const members = `/api/v1/channels/${channelId}/members`;
  for (const { userId } of [host, author, peer]) {
    expect((await admin.client.request("POST", members, { kind: "user", id: userId })).status).toBe(200);
  }
  const turn = await author.client.request("POST", `${path(id)}/prompts`, { body: "Review workspace" });
  expect(turn.status).toBe(200);
  const promptId = turn.body!.id as string;
  const command = await device.command("prompt", id);
  device.ack(command.id);
  device.event(id, { type: "prompt.started", promptId });
  await eventually(
    async () =>
      (await su.query("select status from app.work_prompts where id=$1", [promptId])).rows[0]?.status ===
      "running",
  );
  const { generation } = WorkspaceMcpGrant.parse(command.payload.workspaceMcp);
  const work = stack.built.workSession;
  await asTenant(author, async (tx) => {
    const principal = await work.resolveMcpPrincipal(
      tx,
      { organizationId: org, deviceId, ownerUserId: host.userId },
      { sessionId: id, promptId, generation },
    );
    if (!principal) throw new Error("Missing workspace principal");
    expect(await work.retainMcpSources(tx, principal, [mcpConversationSource(channelId)])).toBe(true);
  });
  expect((await detail(peer, id)).session.id).toBe(id);
  expect((await admin.client.request("DELETE", `${members}/user/${peer.userId}`)).status).toBe(200);
  expect((await peer.client.request("GET", path(id))).status).toBe(404);
  expect(await listed(peer, id)).toBeUndefined();
  expect((await assign(admin, id, peer, "owner", 1)).status).toBe(404);
  expect((await detail(host, id)).session.id).toBe(id);
});
