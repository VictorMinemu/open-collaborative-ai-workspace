import { randomUUID } from "node:crypto";
import {
  DEFAULT_WORK_ZONE_USER_PREFERENCES,
  WORK_SESSION_GRAINS as G,
  RUNTIME_BYPASS_LITERALS,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  createBotProfile,
  errorCode,
  grantBotConsent,
  invite,
  pairDevice,
  startSession,
} from "../../testing-workzone";
import type { AgentControlsLayer } from "./context";
import type { WorkSessionStartInput, WorkSessionStartOptions, WorkSessionStartResult } from "./start";

/**
 * Phase 07.13.1.1.3 (D-01, D-02, D-03, D-08; ADR-0050): a member's own Work Zone start preference. `GET` / `PUT
 * /me/work-zone-preferences` are per caller, decided with `work_session.create` (the grain that lets a person start a
 * session from the New session dialog), audited as `work_zone_preferences.updated` with the changed keys and, for the
 * default mode, its from / to values only. Nobody reads or changes another member's preference, in no organization.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };
const PATH = "/api/v1/me/work-zone-preferences";

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let alex: TestClient;
let alexId: string;
let dana: TestClient;
let danaId: string;
let orgId: string;
const orgB = randomUUID();
const userB = randomUUID();

async function audit(action: string) {
  return (
    await su.query(
      "select resource_id, user_id, metadata from app.audit_events where action = $1 and organization_id = $2 order by occurred_at",
      [action, orgId],
    )
  ).rows as Array<{ resource_id: string; user_id: string; metadata: Record<string, unknown> }>;
}

async function rowOf(userId: string) {
  const r = await su.query(
    "select organization_id, default_permission_mode, remember_last_mode, last_permission_mode, updated_at::text as updated_at from app.work_zone_user_preferences where user_id = $1",
    [userId],
  );
  return r.rows[0] as
    | {
        organization_id: string;
        default_permission_mode: string;
        remember_last_mode: boolean;
        last_permission_mode: string | null;
        updated_at: string;
      }
    | undefined;
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status).toBe(200);
  orgId = (setup.body!.organization as { id: string }).id;
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam", "developer"));
  ({ client: alex, userId: alexId } = await invite(stack, admin, "alex@example.test", "Alex", "developer"));
  ({ client: dana, userId: danaId } = await invite(stack, admin, "dana@example.test", "Dana", "developer"));
  // Another organization's member with a saved preference (seeded as the superuser).
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("insert into auth.user (id, name, email) values ($1, 'B', $2)", [
    userB,
    `${userB}@other.test`,
  ]);
  await su.query(
    "insert into app.work_zone_user_preferences (organization_id, user_id, default_permission_mode, remember_last_mode, last_permission_mode) values ($1, $2, 'fullAccess', false, 'auto')",
    [orgB, userB],
  );
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("GET / PUT /me/work-zone-preferences (07.13.1.1.3 D-02)", () => {
  it("a first GET answers the defaults and writes no row", async () => {
    const res = await sam.request("GET", PATH);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
    expect(await rowOf(samId)).toBeUndefined();
  });

  it("PUT saves Full access as the default even where the organization refuses it, audited with from / to", async () => {
    const res = await sam.request("PUT", PATH, { defaultPermissionMode: "fullAccess" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      defaultPermissionMode: "fullAccess",
      rememberLastMode: true,
      lastPermissionMode: null,
    });
    expect((await sam.request("GET", PATH)).body).toEqual(res.body);
    const rows = await audit("work_zone_preferences.updated");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.resource_id).toBe(samId);
    expect(rows[0]!.metadata).toEqual({
      changed: ["defaultPermissionMode"],
      from: "default",
      to: "fullAccess",
    });
  });

  it("PUT of the switch is audited without from / to; the same body again writes and audits nothing", async () => {
    const res = await sam.request("PUT", PATH, { rememberLastMode: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      defaultPermissionMode: "fullAccess",
      rememberLastMode: false,
      lastPermissionMode: null,
    });
    let rows = await audit("work_zone_preferences.updated");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.metadata).toEqual({ changed: ["rememberLastMode"] });

    const before = await rowOf(samId);
    const again = await sam.request("PUT", PATH, { rememberLastMode: false });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(res.body);
    rows = await audit("work_zone_preferences.updated");
    expect(rows).toHaveLength(2);
    expect((await rowOf(samId))!.updated_at).toBe(before!.updated_at);
  });

  it("400 for an empty body, the API-only last mode, every runtime literal and a wrong type; nothing written", async () => {
    const before = await rowOf(samId);
    for (const body of [
      {},
      { lastPermissionMode: "plan" },
      // The runtime bypass literals come from the contracts (the guard keeps them to the ADR-0012 path).
      ...RUNTIME_BYPASS_LITERALS.map((literal) => ({ defaultPermissionMode: literal })),
      { rememberLastMode: "no" },
    ]) {
      const res = await sam.request("PUT", PATH, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await rowOf(samId)).toEqual(before);
    expect(await audit("work_zone_preferences.updated")).toHaveLength(2);
  });

  it("another member reads their own defaults and their PUT never touches Sam's row", async () => {
    const samBefore = await rowOf(samId);
    const res = await alex.request("GET", PATH);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
    const put = await alex.request("PUT", PATH, { defaultPermissionMode: "plan" });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toEqual({
      defaultPermissionMode: "plan",
      rememberLastMode: true,
      lastPermissionMode: null,
    });
    expect(await rowOf(samId)).toEqual(samBefore);
    expect((await rowOf(alexId))!.default_permission_mode).toBe("plan");
    const rows = await audit("work_zone_preferences.updated");
    expect(rows.at(-1)).toMatchObject({ resource_id: alexId, user_id: alexId });
  });

  it("another organization's row is never what this organization reads, and none of its requests change it", async () => {
    for (const c of [sam, alex]) {
      const res = await c.request("GET", PATH);
      expect(res.body).not.toEqual({
        defaultPermissionMode: "fullAccess",
        rememberLastMode: false,
        lastPermissionMode: "auto",
      });
    }
    expect(await rowOf(userB)).toMatchObject({
      organization_id: orgB,
      default_permission_mode: "fullAccess",
      remember_last_mode: false,
      last_permission_mode: "auto",
    });
  });

  // Phase 07.22 (D-02): the standard role holds `work_session.create`, so "no Work Zone" is a module deny (ADR-0024);
  // a standard member's 200 is proven in standard-workzone.int.test.ts.
  it("403 under a Work Zone module deny until the module is back on", async () => {
    const off = await admin.request("PUT", "/api/v1/module-access", {
      module: "work_zone",
      scopeUnitId: null,
      subject: { kind: "user", userId: danaId },
      enabled: false,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    try {
      const get = await dana.request("GET", PATH);
      expect(get.status, JSON.stringify(get.body)).toBe(403);
      expect(errorCode(get)).toBeDefined();
      const put = await dana.request("PUT", PATH, { defaultPermissionMode: "auto" });
      expect(put.status, JSON.stringify(put.body)).toBe(403);
      expect(await rowOf(danaId)).toBeUndefined();
    } finally {
      const on = await admin.request("PUT", "/api/v1/module-access", {
        module: "work_zone",
        scopeUnitId: null,
        subject: { kind: "user", userId: danaId },
        enabled: true,
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
    }
    const back = await dana.request("GET", PATH);
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
  });
});

// ---------------------------------------------------------------- the last used mode (D-03)

let device: FakeDevice;
let deviceId: string;
let projectId: string;
let botId: string;

/** A member's last used mode as stored (null when there is no row or none recorded). */
async function lastOf(userId: string): Promise<string | null> {
  return (await rowOf(userId))?.last_permission_mode ?? null;
}

/** Start through the app's own module as Sam, in his tenant transaction (what the bot and proposal routes do). */
function startAsSam(
  body: WorkSessionStartInput,
  opts?: WorkSessionStartOptions,
): Promise<WorkSessionStartResult> {
  return stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, (tx) =>
    stack.built.workSession.start(tx, { userId: samId, organizationId: orgId, clientKind: null }, body, opts),
  );
}

/** The device takes the session.start command; the API has processed the ack before the next step. */
async function ackStart(sessionId: string) {
  const command = await device.command("session.start", sessionId);
  device.ack(command.id);
  await eventually(async () => {
    const r = await su.query("select status from app.device_commands where id = $1", [command.id]);
    return r.rows[0]?.status === "acked";
  });
}

const botLayer = (): AgentControlsLayer => ({
  agentId: botId,
  maxMode: "acceptEdits",
  allowFullAccess: false,
  tainted: false,
  isolated: false,
  models: ["opus", "sonnet"],
  efforts: ["low", "medium", "high"],
  contextWindows: [],
  fastMode: "allowed",
});

describe("the API records the last mode a person chose, and nothing else (07.13.1.1.3 D-03)", () => {
  let alexBefore: Awaited<ReturnType<typeof rowOf>>;
  let prefAudits: number;

  beforeAll(async () => {
    const paired = await pairDevice(stack, sam, "Sam's MacBook");
    deviceId = paired.deviceId;
    ({ device, projectId } = await connectWithProject(stack, sam, paired.token, {
      localId: "lp_billing",
      name: "billing-api",
    }));
    // The device opts in to Full access; the organization's policy (the defaults) still refuses it.
    device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], true);
    await eventually(async () => {
      const r = await su.query("select runtime_catalog, full_access_opt_in from app.devices where id = $1", [
        deviceId,
      ]);
      return (r.rows[0].runtime_catalog as unknown[]).length === 2 && r.rows[0].full_access_opt_in === true;
    });
    // Sam's personal bot, seeded directly: no OpenClaw cell is involved in starting a session.
    botId = randomUUID();
    await su.query(
      `insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, status, scope, owner_user_id)
       values ($1, $2, 'Scout', 'scout', '', 'mock', 'mock', 'ready', 'personal', $3)`,
      [botId, orgId, samId],
    );
    // The initial selection exercises a supplied layer. Delivery also requires a live profile and owner consent.
    await createBotProfile(sam, botId, {
      deviceId,
      runtime: "claude-code",
      projectIds: [projectId],
      defaultModel: null,
      allowedModels: [],
      defaultEffort: null,
      allowedEfforts: [],
      defaultContextWindow: null,
      allowedContextWindows: [],
      fastMode: "off",
      defaultMode: "default",
      maxMode: "acceptEdits",
      worktree: true,
      maxConcurrent: 10,
      promptsPerHour: 120,
      wakesPerSessionDay: 20,
      actOnOutsideContent: false,
    });
    await grantBotConsent(sam, deviceId, botId, { allowFullAccess: false });
    await grantSessionActions(admin, { agentId: botId }, [G.VIEW, G.PROMPT]);
    alexBefore = await rowOf(alexId);
    prefAudits = (await audit("work_zone_preferences.updated")).length;
  }, 180_000);

  it("the gate is unchanged: a saved Full access default never changes what a start runs in", async () => {
    expect((await sam.request("GET", PATH)).body).toMatchObject({ defaultPermissionMode: "fullAccess" });
    const implicit = await sam.request("POST", "/api/v1/work-sessions", { projectId });
    expect(implicit.status, JSON.stringify(implicit.body)).toBe(200);
    expect(implicit.body).toMatchObject({ permissionMode: "default" });
    await ackStart(implicit.body!.id as string);
    const refused = await sam.request("POST", "/api/v1/work-sessions", {
      projectId,
      permissionMode: "fullAccess",
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    // Neither a start without a mode nor a refused one is a last used mode.
    expect(await lastOf(samId)).toBeNull();
  });

  it("a person's own start with an explicit mode is recorded; rememberMode: false is not", async () => {
    const res = await sam.request("POST", "/api/v1/work-sessions", {
      projectId,
      permissionMode: "acceptEdits",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await ackStart(res.body!.id as string);
    expect(await lastOf(samId)).toBe("acceptEdits");

    const lowered = await sam.request("POST", "/api/v1/work-sessions", {
      projectId,
      permissionMode: "plan",
      rememberMode: false,
    });
    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    expect(lowered.body).toMatchObject({ permissionMode: "plan" });
    await ackStart(lowered.body!.id as string);
    expect(await lastOf(samId)).toBe("acceptEdits");
  });

  it("an accepted PATCH /settings and a /permissions command are recorded as the decided mode", async () => {
    const id = await startSession(sam, device, projectId, { permissionMode: "acceptEdits" });
    const patched = await sam.request("PATCH", `/api/v1/work-sessions/${id}/settings`, {
      permissionMode: "plan",
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(await lastOf(samId)).toBe("plan");

    const slash = await sam.request("POST", `/api/v1/work-sessions/${id}/commands`, {
      text: "/permissions auto-accept",
    });
    expect(slash.status, JSON.stringify(slash.body)).toBe(200);
    expect(await lastOf(samId)).toBe("acceptEdits");
  });

  it("a bot's start, a proposal's start, a refused or model-only change and a device report are not recorded", async () => {
    const bot = await startAsSam(
      { projectId, deviceId, runtime: "claude-code", permissionMode: "plan", prompt: "fix the login bug" },
      { agent: { layer: botLayer() } },
    );
    expect(bot.ok, JSON.stringify(bot)).toBe(true);
    if (bot.ok) await ackStart(bot.session.id);
    expect(await lastOf(samId)).toBe("acceptEdits");

    const proposal = await startAsSam(
      {
        projectId,
        deviceId,
        runtime: "claude-code",
        permissionMode: "plan",
        prompt: "fix the rounding error",
      },
      { proposedByAgentId: botId, approvalId: randomUUID() },
    );
    expect(proposal.ok, JSON.stringify(proposal)).toBe(true);
    if (proposal.ok) await ackStart(proposal.session.id);
    expect(await lastOf(samId)).toBe("acceptEdits");

    const id = await startSession(sam, device, projectId);
    const full = await sam.request("PATCH", `/api/v1/work-sessions/${id}/settings`, {
      permissionMode: "fullAccess",
    });
    expect(full.status, JSON.stringify(full.body)).toBe(403);
    expect(await lastOf(samId)).toBe("acceptEdits");

    const model = await sam.request("PATCH", `/api/v1/work-sessions/${id}/settings`, { model: "sonnet" });
    expect(model.status, JSON.stringify(model.body)).toBe(200);
    expect(await lastOf(samId)).toBe("acceptEdits");

    // The device reports another mode for a session started without one.
    const reported = await sam.request("POST", "/api/v1/work-sessions", { projectId });
    expect(reported.status, JSON.stringify(reported.body)).toBe(200);
    const rid = reported.body!.id as string;
    await ackStart(rid);
    device.event(rid, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: `rt-${rid}`,
      model: "claude-opus-5-5",
      permissionMode: "auto",
    });
    device.event(rid, { type: "session.state", status: "idle" });
    await eventually(async () => {
      const d = await sam.request("GET", `/api/v1/work-sessions/${rid}`);
      return (d.body?.session as { status?: string } | undefined)?.status === "idle";
    });
    expect(await lastOf(samId)).toBe("acceptEdits");
  });

  it("every write landed on Sam's row only, and none of them added an audit row of its own", async () => {
    expect(await rowOf(alexId)).toEqual(alexBefore);
    expect(await lastOf(alexId)).toBeNull();
    expect(await audit("work_zone_preferences.updated")).toHaveLength(prefAudits);
    const own = await su.query(
      "select count(*)::int as n from app.audit_events where organization_id = $1 and action like '%preference%' and action <> 'work_zone_preferences.updated'",
      [orgId],
    );
    expect(own.rows[0].n).toBe(0);
    expect(await rowOf(userB)).toMatchObject({
      last_permission_mode: "auto",
      default_permission_mode: "fullAccess",
    });
  });
});

// ---------------------------------------------------------------- overlapping saves (review WR-01)

describe("overlapping PUTs are applied one after the other, each audited from the row it changed (07.13.1.1.3 WR-01)", () => {
  let riley: TestClient;
  let rileyId: string;
  let jo: TestClient;
  let joId: string;

  beforeAll(async () => {
    ({ client: riley, userId: rileyId } = await invite(
      stack,
      admin,
      "riley@example.test",
      "Riley",
      "developer",
    ));
    ({ client: jo, userId: joId } = await invite(stack, admin, "jo@example.test", "Jo", "developer"));
  }, 180_000);

  type Res = Awaited<ReturnType<TestClient["request"]>>;

  /**
   * Hold the member's row (an uncommitted insert or a row lock) in a superuser transaction until every PUT waits on it,
   * then let go: the requests then run in the same instant, as two quick changes in Settings do.
   */
  async function overlapBehind(
    hold: string,
    params: unknown[],
    puts: Array<() => Promise<Res>>,
  ): Promise<Res[]> {
    const holder = new pg.Client({ connectionString: stack.db.superuserUrl });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query(hold, params);
      const pending = puts.map((put) => put());
      await eventually(async () => {
        const r = await su.query(
          "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%work_zone_user_preferences%'",
        );
        return r.rows[0].n >= puts.length;
      }, 15_000);
      await holder.query("commit");
      return await Promise.all(pending);
    } finally {
      await holder.end();
    }
  }

  const auditsOf = async (userId: string) =>
    (await audit("work_zone_preferences.updated")).filter((r) => r.resource_id === userId);

  it("the switch and the default mode, saved at once on a saved row, both stay saved", async () => {
    await su.query("insert into app.work_zone_user_preferences (organization_id, user_id) values ($1, $2)", [
      orgId,
      rileyId,
    ]);
    const [a, b] = await overlapBehind(
      "select 1 from app.work_zone_user_preferences where user_id = $1 for update",
      [rileyId],
      [
        () => riley.request("PUT", PATH, { rememberLastMode: false }),
        () => riley.request("PUT", PATH, { defaultPermissionMode: "fullAccess" }),
      ],
    );
    expect(a!.status, JSON.stringify(a!.body)).toBe(200);
    expect(b!.status, JSON.stringify(b!.body)).toBe(200);
    expect(await rowOf(rileyId)).toMatchObject({
      default_permission_mode: "fullAccess",
      remember_last_mode: false,
    });
    const stored = { defaultPermissionMode: "fullAccess", rememberLastMode: false, lastPermissionMode: null };
    expect([a!.body, b!.body]).toContainEqual(stored);
    expect((await riley.request("GET", PATH)).body).toEqual(stored);
    const rows = (await auditsOf(rileyId)).map((r) => r.metadata);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ changed: ["rememberLastMode"] });
    expect(rows).toContainEqual({ changed: ["defaultPermissionMode"], from: "default", to: "fullAccess" });
  });

  it("the same change sent twice before the first row exists is written and audited once", async () => {
    const [a, b] = await overlapBehind(
      "insert into app.work_zone_user_preferences (organization_id, user_id) values ($1, $2)",
      [orgId, joId],
      [
        () => jo.request("PUT", PATH, { defaultPermissionMode: "plan" }),
        () => jo.request("PUT", PATH, { defaultPermissionMode: "plan" }),
      ],
    );
    const stored = { defaultPermissionMode: "plan", rememberLastMode: true, lastPermissionMode: null };
    expect(a!.body).toEqual(stored);
    expect(b!.body).toEqual(stored);
    expect(await rowOf(joId)).toMatchObject({ default_permission_mode: "plan", remember_last_mode: true });
    expect((await auditsOf(joId)).map((r) => r.metadata)).toEqual([
      { changed: ["defaultPermissionMode"], from: "default", to: "plan" },
    ]);
  });

  it("a PUT that changes nothing for a member without a row writes no row and no audit", async () => {
    const { client: kim, userId: kimId } = await invite(stack, admin, "kim@example.test", "Kim", "developer");
    const res = await kim.request("PUT", PATH, { defaultPermissionMode: "default", rememberLastMode: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
    expect(await rowOf(kimId)).toBeUndefined();
    expect(await auditsOf(kimId)).toHaveLength(0);
  });
});
