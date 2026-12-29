import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  Id,
  WORK_SESSION_EXPLICIT_GRAINS,
  WorkSessionTemplate,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  connectWithProject,
  createTeamProject,
  invite,
  linkRepo,
  pairDevice,
  startSession,
} from "../../testing-workzone";
import { createPermissionService, type PermissionService, type ResourceFacts } from "../organization";
import { sessionFacts, sessionResourceOf } from "./facts";

// Independent expectations for an eligible principal in each column of ADR-0079.
const admitted = {
  owner: [
    "VIEW",
    "COMMENT",
    "PROMPT",
    "STEER",
    "QUEUE",
    "REORDER_QUEUE",
    "CANCEL",
    "APPROVE",
    "FILES_VIEW",
    "FILES_REQUEST",
    "FILES_DOWNLOAD",
    "FILES_SHARE",
    "DIFF_VIEW",
    "TERMINAL_VIEW",
    "FULL_CONTROL",
  ],
  collaborator: [
    "VIEW",
    "COMMENT",
    "PROMPT",
    "STEER",
    "QUEUE",
    "FILES_VIEW",
    "FILES_REQUEST",
    "FILES_DOWNLOAD",
    "DIFF_VIEW",
  ],
  reviewer: ["VIEW", "COMMENT", "FILES_VIEW", "DIFF_VIEW"],
  viewer: ["VIEW"],
} satisfies Record<WorkSessionTemplate, (keyof typeof G)[]>;
const actions = Object.values(G);
const agentId = randomUUID();
const fileId = randomUUID();
let stack: TestStack;
let su: pg.Client;
let perms: PermissionService;
let admin: TestClient;
let owner: TestClient;
let peer: TestClient;
let org: string;
let adminId: string;
let ownerId: string;
let department: string;
let team: string;
let project: string;
let repo: string;
let peerId: string;
let host: FakeDevice;
let session: { id: string; deviceId: string; createdBy: string };
const downloads = new Map<string, string>();

const inOrg = <T>(run: (tx: Tx) => Promise<T>) =>
  stack.built.core.db.withTenant({ organizationId: org, userId: ownerId }, run);

const request = () => ({ auth: { userId: ownerId, organizationId: org } }) as unknown as FastifyRequest;
const person = () => ({ kind: "user", userId: ownerId }) as const;
const agent = () => ({ kind: "agent", agentId, onBehalfOfUserId: ownerId }) as const;

async function grant(kind: "user" | "agent", id: string) {
  const issued = await grantSessionActions(admin, kind === "user" ? id : { agentId: id }, actions, project);
  const download = issued.get(G.FILES_DOWNLOAD);
  if (!download) throw new Error("expected an exact download rule");
  downloads.set(id, download);
}

// The source supplies a separate live decision for each principal. Its target never selects the requested file.
function file(kind: "user" | "agent"): NonNullable<ResourceFacts["sessionFile"]> {
  const principalId = kind === "user" ? ownerId : agentId;
  return {
    principalId,
    principalKind: kind,
    activeMember: true,
    sessionId: session.id,
    fileId,
    access: kind === "user" ? "owner" : "share",
    downloadRuleId: downloads.get(principalId) ?? null,
  };
}

function facts(
  tx: Tx,
  sessionTemplate?: WorkSessionTemplate,
  kind: "user" | "agent" = "user",
  tool?: string,
) {
  return sessionFacts(tx, ownerId, session, tool, { sessionTemplate, fileId, sessionFile: file(kind) });
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  perms = createPermissionService(stack.built.core);
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Admin",
    email: "admin@example.test",
    password: "disposable-fixture-password",
    orgName: "Permissions",
  });
  expect(setup.status).toBe(200);
  org = (setup.body!.organization as { id: string }).id;
  adminId = (setup.body!.user as { id: string }).id;
  ({ client: owner, userId: ownerId } = await invite(
    stack,
    admin,
    "owner@example.test",
    "Owner",
    "developer",
  ));
  const member = await invite(stack, admin, "peer@example.test", "Peer", "standard");
  peer = member.client;
  peerId = member.userId;
  const unit = async (kind: "department" | "team", parentId: string | null) => {
    const res = await admin.request("POST", "/api/v1/units", { kind, name: `Session ${kind}`, parentId });
    expect(res.status).toBe(200);
    return res.body!.id as string;
  };
  department = await unit("department", null);
  team = await unit("team", department);
  ({ unitId: project } = await createTeamProject(stack, admin, {
    name: "Permissions",
    parentId: team,
    members: [{ userId: ownerId }, { userId: member.userId }],
  }));
  const { deviceId, token } = await pairDevice(stack, owner, "Permissions host");
  const connected = await connectWithProject(
    stack,
    owner,
    token,
    { localId: "lp_matrix", name: "Matrix" },
    { steer: 1 },
  );
  host = connected.device;
  repo = connected.projectId;
  await linkRepo(stack, {
    organizationId: org,
    unitId: project,
    projectId: connected.projectId,
    deviceId,
    linkedBy: adminId,
  });
  const id = await startSession(owner, host, connected.projectId, { visibility: { kind: "project" } });
  session = { id, createdBy: ownerId, deviceId };
  await su.query(
    `insert into app.agents (id,organization_id,name,username,instructions,model_provider,model_id,status)
    values ($1,$2,'Fixture','fixture','Test','mock','mock-1','ready')`,
    [agentId, org],
  );
  await grant("user", ownerId);
  await grant("agent", agentId);
}, 180_000);

afterAll(async () => {
  try {
    await host?.close().catch(() => {});
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

it.each(WorkSessionTemplate.options)(
  "limits a fully granted creator to %s on the live project",
  async (template) => {
    const expected = new Set(admitted[template].map((key) => G[key]));
    const req = request();
    await inOrg(async (tx) => {
      const resource = await facts(tx, template);
      expect(resource.unitPath).toEqual([department, team, project]);
      expect(resource.relations.has("viewer")).toBe(true);
      expect(resource.relations.has("creator")).toBe(true);
      expect(resource.sessionTemplate).toBe(template);
      expect(resource.sessionId).toBe(session.id);
      expect(actions).toHaveLength(15);
      expect(await perms.viewerCan(req, tx, resource, actions)).toEqual(
        actions.filter((p) => expected.has(p)),
      );
      for (const action of actions) {
        expect((await perms.decide(tx, person(), action, resource)).allowed, action).toBe(
          expected.has(action),
        );
        expect(await perms.can(req, tx, action, resource), action).toBe(expected.has(action));
      }
    });
  },
);

it("validates trusted template values and isolates the source decision from subsequent changes", async () => {
  const invalid = "administrator" as WorkSessionTemplate;
  const row = {
    createdBy: ownerId,
    deviceOwnerUserId: ownerId,
    deviceRevoked: false,
    unitPath: [department, team, project],
    access: ["viewer"],
    sessionId: session.id,
  };
  expect(() => sessionResourceOf(row, ownerId, undefined, { sessionTemplate: invalid })).toThrow();
  const source = file("user");
  const resource = sessionResourceOf(row, ownerId, undefined, {
    sessionTemplate: "collaborator",
    fileId,
    sessionFile: source,
  });
  Object.assign(source, { access: null });
  expect(resource.sessionFile?.access).toBe("owner");
  expect(resource.sessionTemplate).toBe("collaborator");
});

it("intersects both named download grants on the same target, including filtered results", async () => {
  await inOrg(async (tx) => {
    const bot = await facts(tx, "collaborator", "agent");
    const human = await facts(tx, "owner");
    const action = G.FILES_DOWNLOAD;
    expect((await perms.decide(tx, { kind: "agent", agentId }, action, bot)).allowed).toBe(true);
    expect((await perms.decide(tx, person(), action, human)).allowed).toBe(true);
    expect((await perms.decide(tx, agent(), action, bot, human)).allowed).toBe(true);
    expect((await perms.decide(tx, agent(), action, bot)).allowed).toBe(false);
    expect((await perms.decide(tx, agent(), action, human, bot)).allowed).toBe(false);
    expect(await perms.can(request(), tx, action, bot, { as: agent(), onBehalfOfResource: human })).toBe(
      true,
    );
    expect(await perms.filterFor(tx, agent(), [bot], action, (r) => r)).toEqual([]);
    expect(
      await perms.filterFor(
        tx,
        agent(),
        [bot],
        action,
        (r) => r,
        () => human,
      ),
    ).toEqual([bot]);
    const restricted = await facts(tx, "reviewer");
    expect(
      await perms.filterFor(
        tx,
        agent(),
        [bot],
        action,
        (r) => r,
        () => restricted,
      ),
    ).toEqual([]);
    expect(
      (await perms.decide(tx, agent(), G.APPROVE, await facts(tx, "owner", "agent"), human)).allowed,
    ).toBe(false);
  });
});

it("rechecks a download after its exact named grant disappears during the request", async () => {
  const req = request();
  const action = G.FILES_DOWNLOAD;
  const rule = downloads.get(ownerId);
  await inOrg(async (tx) => {
    const resource = await facts(tx, "owner");
    expect(await perms.can(req, tx, action, resource)).toBe(true);
    expect(await perms.viewerCan(req, tx, resource, [action])).toEqual([action]);
    try {
      await su.query("update app.permission_rules set permission=$2 where id=$1", [rule, G.COMMENT]);
      const fresh = await facts(tx, "owner");
      expect((await perms.decide(tx, person(), action, fresh)).allowed).toBe(false);
      expect(await perms.can(req, tx, action, fresh)).toBe(false);
      expect(await perms.viewerCan(req, tx, fresh, [action])).toEqual([]);
      expect(await perms.filter(req, tx, [fresh], action, (r) => r)).toEqual([]);
    } finally {
      await su.query("update app.permission_rules set permission=$2 where id=$1", [rule, action]);
    }
  });
});

it("ignores an assignment from the device, URL, headers or visibility request", async () => {
  const path = `/api/v1/work-sessions/${session.id}`;
  const control = await peer.request("GET", path);
  expect(control.status).toBe(200);
  expect(control.body!.viewerCan).not.toContain(G.APPROVE);
  host.event(session.id, { type: "session.state", status: "idle", sessionTemplate: "owner" });
  const sequence = host.seq;
  await eventually(
    async () =>
      Number(
        (await su.query("select last_local_seq from app.work_sessions where id=$1", [session.id])).rows[0]
          .last_local_seq,
      ) >= sequence,
  );
  const afterEvent = await peer.request("GET", path);
  expect(afterEvent.body!.viewerCan).toEqual(control.body!.viewerCan);
  expect(JSON.stringify(afterEvent.body)).not.toContain("sessionTemplate");
  // The strict checkpoint query refuses unknown fields. Test the header
  // separately so that this early rejection cannot mask a change in rights.
  for (const [caller, template] of [
    [peer, "owner"],
    [owner, "viewer"],
  ] as const) {
    const invalid = await caller.request("GET", `${path}?sessionTemplate=${template}`);
    expect(invalid.status).toBe(400);
    expect(invalid.body).not.toHaveProperty("viewerCan");
  }
  const forged = await peer.request("GET", path, undefined, {
    headers: { "x-session-template": "owner" },
  });
  expect(forged.status).toBe(200);
  expect(forged.body!.viewerCan).toEqual(control.body!.viewerCan);
  const original = await owner.request("GET", path);
  expect(original.status).toBe(200);
  const lowered = await owner.request("GET", path, undefined, {
    headers: { "x-session-template": "viewer" },
  });
  expect(lowered.status).toBe(200);
  expect(lowered.body!.viewerCan).toEqual(original.body!.viewerCan);
  expect(lowered.body!.viewerCan).toContain(G.APPROVE);
  const changed = await peer.request("PUT", `${path}/visibility`, {
    kind: "owner",
    sessionTemplate: "owner",
  });
  expect([400, 403]).toContain(changed.status);
  expect((await peer.request("GET", path)).body!.viewerCan).toEqual(control.body!.viewerCan);
});

type Rule = { permission: string; scope?: string; kind?: "user" | "agent" | "role"; tool?: string };
async function withDeny(rule: Rule, run: (id: string) => Promise<void>) {
  const id = randomUUID();
  const subject = rule.kind ? { user: ownerId, agent: agentId, role: "standard" }[rule.kind] : null;
  await su.query(
    `insert into app.permission_rules(id,organization_id,scope_unit_id,subject_kind,subject_id,permission,tool,effect)
    values ($1,$2,$3,$4,$5,$6,$7,'deny')`,
    [id, org, rule.scope ?? null, rule.kind ?? "everyone", subject, rule.permission, rule.tool ?? null],
  );
  try {
    await run(id);
  } finally {
    await su.query("delete from app.permission_rules where id=$1", [id]);
  }
}

it("applies all fifteen explicit denials and retains independently granted actions without a template", async () => {
  await inOrg(async (tx) => {
    const plain = await facts(tx);
    const assigned = await facts(tx, "owner");
    expect(plain.sessionTemplate).toBeUndefined();
    expect(await perms.viewerCan(request(), tx, plain, actions)).toEqual(actions);
    for (const permission of actions) {
      await withDeny({ permission }, async (ruleId) => {
        for (const r of [plain, assigned]) {
          const decision = await perms.decide(tx, person(), permission, r);
          expect(decision, permission).toMatchObject({ allowed: false, denial: { layer: "org", ruleId } });
        }
        const held = await perms.viewerCan(request(), tx, assigned, actions);
        expect(held).not.toContain(permission);
        if (permission === G.VIEW) expect(held).toEqual([]);
        if (permission === G.PROMPT) {
          for (const child of [G.QUEUE, G.STEER, G.CANCEL, G.REORDER_QUEUE])
            expect(held).not.toContain(child);
        }
        if (permission === G.FILES_VIEW) {
          for (const child of [G.FILES_DOWNLOAD, G.FILES_REQUEST, G.FILES_SHARE])
            expect(held).not.toContain(child);
        }
      });
    }
    expect(await perms.viewerCan(request(), tx, plain, actions)).toEqual(actions);
  });
});

it("intersects the organization, department, team, project, person, agent and tool independently", async () => {
  const layers = [
    { layer: "org" },
    { layer: "unit", scope: department },
    { layer: "unit", scope: team },
    { layer: "unit", scope: project },
    { layer: "user", kind: "user" },
    { layer: "agent", kind: "agent" },
    { layer: "tool", tool: "Queue" },
  ] as const;
  await inOrg(async (tx) => {
    const human = await facts(tx, "owner", "user", "Queue");
    const bot = await facts(tx, "owner", "agent", "Queue");
    const acting = (action: (typeof actions)[number]) => perms.decide(tx, agent(), action, bot, human);
    expect((await acting(G.CANCEL)).allowed).toBe(true);
    for (const item of layers) {
      await withDeny({ ...item, permission: G.QUEUE }, async (ruleId) => {
        expect(await acting(G.QUEUE)).toMatchObject({
          allowed: false,
          denial: { layer: item.layer, ruleId },
        });
        expect((await acting(G.CANCEL)).allowed).toBe(false);
        expect((await acting(G.REORDER_QUEUE)).allowed).toBe(false);
        expect((await acting(G.FULL_CONTROL)).allowed).toBe(true);
        expect((await perms.decide(tx, person(), G.QUEUE, human)).allowed).toBe(item.layer === "agent");
        expect((await perms.decide(tx, { kind: "agent", agentId }, G.QUEUE, bot)).allowed).toBe(
          item.layer === "user",
        );
      });
    }
    expect((await acting(G.CANCEL)).allowed).toBe(true);
  });
});

it("prefers an organization denial to a tool denial in either insertion order", async () => {
  const upper = { permission: G.PROMPT };
  const lower = { permission: G.PROMPT, tool: "Queue" };
  const check = () =>
    inOrg(async (tx) => {
      const r = await facts(tx, "owner", "user", "Queue");
      expect((await perms.decide(tx, person(), G.PROMPT, r)).denial?.layer).toBe("org");
      expect((await perms.decide(tx, person(), G.QUEUE, r)).allowed).toBe(false);
      expect((await perms.decide(tx, person(), G.FULL_CONTROL, r)).allowed).toBe(true);
    });
  await withDeny(upper, () => withDeny(lower, check));
  await withDeny(lower, () => withDeny(upper, check));
});

it("does not combine a bot's action with a person's rights on a different session", async () => {
  const other = await startSession(owner, host, repo);
  await inOrg(async (tx) => {
    const bot = await facts(tx, "owner", "agent");
    const human = await sessionFacts(tx, ownerId, { ...session, id: other }, undefined, {
      sessionTemplate: "owner",
    });
    expect((await perms.decide(tx, person(), G.QUEUE, human)).allowed).toBe(true);
    expect((await perms.decide(tx, agent(), G.QUEUE, bot, human)).allowed).toBe(false);
    expect((await perms.decide(tx, agent(), G.PROMPT, bot, human)).allowed).toBe(false);
  });
});

it("cannot evade a human tool restriction with an unrelated file decision for the same IDs", async () => {
  await withDeny({ kind: "user", permission: G.FILES_DOWNLOAD, tool: "Download" }, () =>
    inOrg(async (tx) => {
      const bot = await facts(tx, "owner", "agent", "Download");
      const denied = await facts(tx, "owner", "user", "Download");
      const other = await facts(tx, "owner", "user", "Preview");
      expect((await perms.decide(tx, person(), G.FILES_DOWNLOAD, other)).allowed).toBe(true);
      expect((await perms.decide(tx, agent(), G.FILES_DOWNLOAD, bot, denied)).allowed).toBe(false);
      expect((await perms.decide(tx, agent(), G.FILES_DOWNLOAD, bot, other)).allowed).toBe(false);
    }),
  );
});

it("requires independent source access, principal, live membership and exact rule IDs from both principals", async () => {
  await inOrg(async (tx) => {
    const bot = await facts(tx, "owner", "agent");
    const human = await facts(tx, "collaborator");
    const can = async (a: ResourceFacts, h: ResourceFacts) =>
      (await perms.decide(tx, agent(), G.FILES_DOWNLOAD, a, h)).allowed;
    expect(await can(bot, human)).toBe(true);
    for (const kind of ["agent", "user"] as const) {
      for (const change of [
        { sessionId: randomUUID() },
        { fileId: randomUUID() },
        { principalId: randomUUID() },
        { activeMember: false },
        { access: null },
        { downloadRuleId: null },
        { downloadRuleId: randomUUID() },
        { downloadRuleId: file(kind === "user" ? "agent" : "user").downloadRuleId },
      ]) {
        const resource = await sessionFacts(tx, ownerId, session, undefined, {
          sessionTemplate: "owner",
          fileId,
          sessionFile: { ...file(kind), ...change },
        });
        expect(kind === "agent" ? await can(resource, human) : await can(bot, resource)).toBe(false);
      }
    }
    for (const kind of ["user", "agent"] as const) {
      for (const permission of [G.FILES_VIEW, G.VIEW]) {
        await withDeny({ kind, permission }, async () => {
          expect(await can(bot, human)).toBe(false);
        });
      }
    }
    const req = request();
    const opts = { as: agent(), onBehalfOfResource: human };
    const current = () => perms.can(req, tx, G.FILES_DOWNLOAD, bot, opts);
    expect(await current()).toBe(true);
    try {
      await su.query(
        "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
        [org, ownerId],
      );
      expect(await current()).toBe(false);
    } finally {
      await su.query(
        "update app.org_members set deactivated_at=null where organization_id=$1 and user_id=$2",
        [org, ownerId],
      );
    }
    expect(await current()).toBe(true);
    try {
      await su.query("update app.agents set status='disabled' where id=$1", [agentId]);
      expect(await current()).toBe(false);
    } finally {
      await su.query("update app.agents set status='ready' where id=$1", [agentId]);
    }
    expect(await current()).toBe(true);
  });
});

it("rechecks the acting person's role and module access at download even after a positive preview", async () => {
  await withDeny({ kind: "role", permission: "work_session.*" }, () =>
    inOrg(async (tx) => {
      const req = request();
      const can = async () => {
        const bot = await facts(tx, "owner", "agent");
        const human = await facts(tx, "owner");
        return perms.can(req, tx, G.FILES_DOWNLOAD, bot, { as: agent(), onBehalfOfResource: human });
      };
      expect(await can()).toBe(true);
      try {
        await su.query("update app.org_members set role='standard' where organization_id=$1 and user_id=$2", [
          org,
          ownerId,
        ]);
        expect(await can()).toBe(false);
      } finally {
        await su.query(
          "update app.org_members set role='developer' where organization_id=$1 and user_id=$2",
          [org, ownerId],
        );
      }
      expect(await can()).toBe(true);
    }),
  );
});

it("removes the whole Work Zone module and preserves only the owner's history on a revoked device", async () => {
  await withDeny({ scope: team, permission: "work_session.*" }, () =>
    inOrg(async (tx) => {
      const human = await facts(tx, "owner");
      expect(await perms.viewerCan(request(), tx, human, actions)).toEqual([]);
      const bot = await facts(tx, "owner", "agent");
      expect((await perms.decide(tx, agent(), G.FILES_DOWNLOAD, bot, human)).allowed).toBe(false);
    }),
  );
  try {
    await su.query("update app.devices set revoked_at=now() where id=$1", [session.deviceId]);
    await inOrg(async (tx) => {
      const human = await facts(tx, "owner");
      expect(await perms.viewerCan(request(), tx, human, actions)).toEqual([G.VIEW]);
      expect((await perms.decide(tx, person(), "work_session.configure", human)).allowed).toBe(false);
      expect((await perms.decide(tx, person(), "work_session.archive", human)).allowed).toBe(true);
    });
  } finally {
    await su.query("update app.devices set revoked_at=null where id=$1", [session.deviceId]);
  }
});

it("preserves prompt, queue, steer, interrupt and settings and requires an independent diff grant without a template", async () => {
  const id = await startSession(owner, host, repo, { visibility: { kind: "project" } });
  const path = `/api/v1/work-sessions/${id}`;
  const ref = { ...session, id };
  await inOrg(async (tx) => {
    const plain = await sessionFacts(tx, peerId, ref);
    const actor = { kind: "user", userId: peerId } as const;
    for (const permission of actions) {
      expect((await perms.decide(tx, actor, permission, plain)).allowed, permission).toBe(
        permission === G.VIEW || permission === G.PROMPT,
      );
    }
    const ceiling = await sessionFacts(tx, peerId, ref, undefined, { sessionTemplate: "owner" });
    for (const permission of [
      G.APPROVE,
      "work_session.archive",
      G.FULL_CONTROL,
      G.QUEUE,
      G.DIFF_VIEW,
    ] as const) {
      expect((await perms.decide(tx, actor, permission, ceiling)).allowed, permission).toBe(false);
    }
  });
  const detail = await peer.request("GET", path);
  expect(detail.body!.viewerCan).toEqual([
    G.PROMPT,
    "attachment.upload",
    "work_session.configure",
    "work_session.interrupt",
  ]);
  // Configuration still requires the daemon's catalog. Full access also needs local opt-in.
  const configure = () => peer.request("PATCH", `${path}/settings`, { model: "sonnet" });
  expect((await configure()).status).toBe(403);
  host.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog from app.devices where id=$1", [session.deviceId]);
    return r.rows[0].runtime_catalog.length === 1;
  });
  expect((await peer.request("PATCH", `${path}/settings`, { permissionMode: "fullAccess" })).status).toBe(
    403,
  );
  expect((await configure()).status).toBe(200);
  host.ack((await host.command("session.configure", id)).id);
  expect((await peer.request("GET", `${path}/diff`)).status).toBe(404);
  const diffRule = (await grantSessionActions(admin, peerId, [G.DIFF_VIEW], project)).get(G.DIFF_VIEW)!;
  try {
    const pending = peer.request("GET", `${path}/diff`);
    const diff = await host.command("diff.request", id);
    host.ack(diff.id);
    host.send({
      type: "diff.result",
      requestId: diff.id,
      files: [],
      patch: "",
      branch: "test",
      headSha: "abc",
    });
    expect((await pending).status).toBe(200);
  } finally {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${diffRule}`)).status).toBe(200);
  }
  expect((await peer.request("GET", `${path}/diff`)).status).toBe(404);
  const sent = await peer.request("POST", `${path}/prompts`, { body: "first" });
  expect(sent.status).toBe(200);
  const first = await host.command("prompt", id);
  host.ack(first.id);
  host.event(id, { type: "prompt.started", promptId: first.payload.promptId });
  await eventually(
    async () =>
      (await su.query("select status from app.work_sessions where id=$1", [id])).rows[0].status === "running",
  );
  // Keep the unassigned viewer and immediate turn above on their original rights.
  const issued = await grantSessionActions(admin, peerId, [G.QUEUE, G.STEER], project);
  try {
    const queued = await peer.request("POST", `${path}/prompts`, { body: "second" });
    expect(queued.body!.status).toBe("queued");
    const url = `${path}/prompts/${queued.body!.id}`;
    expect((await peer.request("PATCH", url, { body: "updated" })).status).toBe(200);
    expect((await peer.request("POST", `${url}/steer`)).status).toBe(200);
    const steer = await host.command("prompt", id);
    expect(steer.payload.delivery).toBe("steer");
    host.ack(steer.id);
    expect((await peer.request("POST", `${path}/interrupt`)).status).toBe(200);
    host.ack((await host.command("interrupt", id)).id);
    expect((await peer.request("POST", `${path}/archive`)).status).toBe(403);
  } finally {
    for (const rule of issued.values()) {
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${rule}`)).status).toBe(200);
    }
  }
});

describe("manager-issued grants on a second signed project", () => {
  let core: Awaited<ReturnType<typeof workSessionCore>>;
  let id: string;
  let sponsorAgent: string;
  const rules = "/api/v1/permission-rules";
  type Grain = (typeof G)[keyof typeof G];

  beforeAll(async () => {
    core = await workSessionCore(stack, admin, su);
    const session = await core.start();
    id = session.id;
    core.device.ack(session.command.id);
    core.device.event(id, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: randomUUID(),
    });
    core.device.event(id, { type: "session.state", status: "idle" });
    await deviceBarrier(core.device);
    const bot = await core.sponsor.client.request("POST", "/api/v1/agents/personal", { name: "Scout" });
    expect(bot.status).toBe(200);
    sponsorAgent = Id.parse((bot.body!.agent as { id: string }).id);
    await su.query("update app.agents set status='ready' where organization_id=$1 and id=$2", [
      core.organizationId,
      sponsorAgent,
    ]);
  }, 180_000);
  afterAll(async () => {
    await core?.device.close();
  });

  async function revoke(ruleId: string) {
    expect((await admin.request("DELETE", `${rules}/${ruleId}`)).status).toBe(200);
  }

  async function rule(userId: string, permission: string, effect: "allow" | "deny") {
    const result = await admin.request("POST", rules, {
      subjectKind: "user",
      subjectId: userId,
      permission,
      effect,
      scopeUnitId: core.unitId,
    });
    expect(result.status, permission).toBe(200);
    return Id.parse(result.body!.id);
  }

  function decision(userId: string, action: Grain, agent?: string) {
    return stack.built.core.db.withTenant({ organizationId: core.organizationId, userId }, async (tx) => {
      const target = { id, createdBy: core.host.userId, deviceId: core.deviceId };
      const person = await sessionFacts(tx, userId, target);
      if (!agent) return (await perms.decide(tx, { kind: "user", userId }, action, person)).allowed;
      const actor = await sessionFacts(tx, userId, target, undefined, { agentId: agent });
      return (
        await perms.decide(
          tx,
          { kind: "agent", agentId: agent, onBehalfOfUserId: userId },
          action,
          actor,
          person,
        )
      ).allowed;
    });
  }

  it("a wildcard never unlocks a new action", async () => {
    const subject = core.sponsor.userId;
    const wildcard = await rule(subject, "work_session.*", "allow");
    try {
      expect(await decision(subject, G.PROMPT)).toBe(true);
      for (const action of WORK_SESSION_EXPLICIT_GRAINS)
        expect(await decision(subject, action), action).toBe(false);
      const granted = await grantSessionActions(admin, subject, [G.QUEUE], core.unitId);
      expect(await decision(subject, G.QUEUE)).toBe(true);
      expect(await decision(subject, G.QUEUE, sponsorAgent)).toBe(false);
      const bot = await grantSessionActions(
        admin,
        { agentId: sponsorAgent },
        [G.VIEW, G.PROMPT, G.QUEUE, G.APPROVE],
        core.unitId,
      );
      expect(await decision(subject, G.QUEUE, sponsorAgent)).toBe(true);
      expect(await decision(subject, G.APPROVE, sponsorAgent)).toBe(false);
      const deny = await rule(subject, "work_session.*", "deny");
      expect(await decision(subject, G.QUEUE)).toBe(false);
      expect(await decision(subject, G.QUEUE, sponsorAgent)).toBe(false);
      await revoke(deny);
      expect(await decision(subject, G.QUEUE, sponsorAgent)).toBe(true);
      await revoke(granted.get(G.QUEUE)!);
      expect(await decision(subject, G.QUEUE, sponsorAgent)).toBe(false);
      for (const grant of bot.values()) await revoke(grant);
    } finally {
      await revoke(wildcard);
    }
  });

  it("applies all sixty ceilings to a witnessed participant with real project grants", async () => {
    const member = core.requester;
    const uid = member.userId;
    const base = `/api/v1/work-sessions/${id}`;
    const endpoint = `${base}/participants/${uid}/template`;
    const change = async (template: WorkSessionTemplate, expectedRevision: number) => {
      const response = await admin.request("PUT", endpoint, { template, expectedRevision });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ userId: uid, sessionId: id, template, revision: expectedRevision + 1 });
    };
    const { session } = await sessionView(member.client, id);
    const prompt = await submitPrompt(admin, id);
    const command = await core.device.command("prompt", id);
    core.device.ack(command.id);
    const fileId = randomUUID();
    // A synthetic ready attachment references the real host's original prompt. No storage service is required.
    await su.query(
      `insert into app.attachments(id,organization_id,conversation_id,work_prompt_id,uploader_id,filename,declared_type,content_type,size_bytes,status,sha256)
    values ($1,$2,$3,$4,$5,'example.txt','text/plain','text/plain',1,'ready',repeat('0',64))`,
      [fileId, core.organizationId, session.conversationId, prompt, core.host.userId],
    );
    const grants = new Map<Grain, string>();

    const has = async (action: Grain, template?: WorkSessionTemplate) =>
      stack.built.core.db.withTenant({ organizationId: core.organizationId, userId: uid }, async (tx) => {
        const source = await tx.execute(sql`
        select a.id from app.attachments a
        join app.work_prompts p on p.organization_id=a.organization_id and p.id=a.work_prompt_id
        join app.org_members m on m.organization_id=a.organization_id and m.user_id=${uid}
        where a.id=${fileId} and a.status='ready' and a.uploader_id<>${uid}
        and p.work_session_id=${id} and m.deactivated_at is null`);
        const resource = await sessionFacts(tx, uid, session, undefined, {
          fileId,
          sessionFile: {
            sessionId: id,
            fileId,
            principalKind: "user",
            principalId: uid,
            access: "share",
            activeMember: source.rows.length === 1,
            downloadRuleId: grants.get(G.FILES_DOWNLOAD) ?? null,
          },
        });
        expect(resource.sessionTemplate).toBe(template);
        expect(resource.sessionFile?.activeMember).toBe(true);
        return (await perms.decide(tx, { kind: "user", userId: uid }, action, resource)).allowed;
      });
    const give = async (actions: Grain[], who = uid) => {
      const issued = await grantSessionActions(admin, who, actions, core.unitId);
      if (who === uid) for (const [action, ruleId] of issued) grants.set(action, ruleId);
    };
    for (const action of actions)
      expect(await has(action), action).toBe(action === G.VIEW || action === G.PROMPT);
    await give([G.FULL_CONTROL]);
    for (const action of actions)
      expect(await has(action), action).toBe(
        action === G.VIEW || action === G.PROMPT || action === G.FULL_CONTROL,
      );
    await give([G.FULL_CONTROL], core.host.userId);
    await give(actions.filter((action) => action !== G.FULL_CONTROL));
    // No assignment preserves independently resolved access. It never creates rights.
    for (const action of actions) expect(await has(action), action).toBe(true);
    let revision = 0;
    for (const template of ["viewer", "reviewer", "collaborator", "owner"] as const) {
      await change(template, revision++);
      const expected: readonly Grain[] = admitted[template].map((key) => G[key]);
      for (const action of actions)
        expect(await has(action, template), `${template} / ${action}`).toBe(expected.includes(action));
    }
    // Even full control cannot stand in for another named right. Keep the last file rule ID until the next grant.
    for (const action of WORK_SESSION_EXPLICIT_GRAINS) {
      await revoke(grants.get(action)!);
      expect(await has(action, "owner"), action).toBe(false);
      await give([action]);
      expect(await has(action, "owner"), action).toBe(true);
    }
    const dependencies: [Grain, Grain[]][] = [
      [G.PROMPT, [G.STEER, G.QUEUE, G.REORDER_QUEUE, G.CANCEL]],
      [G.QUEUE, [G.REORDER_QUEUE, G.CANCEL]],
      [G.FILES_VIEW, [G.FILES_DOWNLOAD, G.FILES_SHARE, G.FILES_REQUEST]],
      [G.VIEW, actions.filter((action) => action !== G.VIEW)],
    ];
    for (const [parent, children] of dependencies) {
      const denial = await rule(uid, parent, "deny");
      try {
        for (const child of children) expect(await has(child, "owner"), `${parent} -> ${child}`).toBe(false);
        if (parent !== G.VIEW) expect(await has(G.FULL_CONTROL, "owner")).toBe(true);
      } finally {
        await revoke(denial);
      }
      for (const child of children) expect(await has(child, "owner"), child).toBe(true);
    }
    expect((await core.outsider.client.request("GET", base)).status).toBe(404);
    expect((await core.denied.client.request("GET", base)).status).toBe(404);
    expect(
      (
        await core.outsider.client.request("PUT", endpoint, {
          template: "viewer",
          expectedRevision: revision,
        })
      ).status,
    ).toBe(404);
    expect(await has(G.QUEUE, "owner")).toBe(true);
  }, 90_000);
});
