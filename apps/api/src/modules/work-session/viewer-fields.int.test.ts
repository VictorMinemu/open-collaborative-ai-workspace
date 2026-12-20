import { randomUUID } from "node:crypto";
import {
  type Device,
  EphemeralTypes,
  EventTypes,
  WORK_SESSION_GRAINS as G,
  PromptControlTarget,
  WorkHistoryPage,
  WorkSessionTerminal,
  WorkTranscriptPage,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { eventually, FakeDevice, sleep } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
} from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  createTeamProject,
  grantWorkHost,
  invite,
  linkRepo,
  pairDevice,
  setAudience,
  settled,
  shareDevice,
  startSession,
} from "../../testing-workzone";

/**
 * Phase 07.10-02 (PD-02, PD-04; UI-SPEC R2; 07.9 D-11, D-12, D-14): a session row is shaped for the person who reads
 * it. Its team project is named only to the people who may open that project and to the session's creator; the owner
 * of the device a linked repository lives on (D-11) reads the session without the project (`teamProject: null`,
 * `teamProjectHidden: true`). Before this plan every DTO carried the project whoever asked: the 07.9 D-14 leak, proven
 * RED first here. Real PostgreSQL and Redis, the real routes, a contracts-level fake device.
 *
 * Cast: Víctor (admin of A, outside Payroll's roster), Dana (developer, owns "Dana's Laptop" with the repository `api`
 * linked to the team project Payroll and the personal repository `scratch`; not in Payroll), Leo and Pia (developers,
 * Payroll members, grants on Dana's device), Max (developer, a Payroll member who creates a session and then leaves
 * the project, D-12), Eve (the admin of organization B, with her own device and team project), Tom (07.10-07: a member
 * of the team Ledgerline, assigned to Payroll; not a direct member).
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };
const PAYROLL = "Payroll";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Res = { status: number; body: Record<string, unknown> | null };

let stack: TestStack;
let su: pg.Client;
let orgId: string;
let admin: TestClient;
let adminId: string;
let dana: TestClient;
let danaId: string;
let leo: TestClient;
let leoId: string;
let pia: TestClient;
let piaId: string;
let max: TestClient;
let maxId: string;
let eve: TestClient;
let eveId: string;
let orgB: string;
let device: FakeDevice;
let deviceId: string;
let apiRepo: string;
let scratchRepo: string;
let payroll: string;
/** Payroll's department. */
let financeId: string;
/** Leo's session on `api` (Payroll), running on Dana's device. */
let leoSession: string;
/** Max's session on `api`; Max then leaves Payroll (D-12). */
let maxSession: string;
/** Dana's session on her personal repository. */
let danaSession: string;
/** Organization B: Eve's device, her team project and her session on its linked repository. */
let eveDevice: FakeDevice;
let eveProject: string;
let eveSession: string;

async function ok(res: Promise<Res>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const list = async (as: TestClient) => (await ok(as.request("GET", "/api/v1/work-sessions"))) as Json;
const row = async (as: TestClient, id: string) =>
  ((await list(as)).sessions as Json[]).find((s) => s.id === id);
const detail = async (as: TestClient, id: string) =>
  (await ok(as.request("GET", `/api/v1/work-sessions/${id}`))) as Json;

/** Organization B: Eve leaves A and becomes the admin of her own organization (the 07.5 / 07.9-04 matrix pattern). */
async function moveToOrgB(userId: string): Promise<string> {
  const id = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [id, `o-${id}`]);
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    id,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [id, userId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [id, userId]);
  return id;
}

/** Pair a device for `owner`, announce `repos` and return the device and each repository's id by name. */
async function deviceWith(owner: TestClient, name: string, repos: string[], terminal = false) {
  const paired = await pairDevice(stack, owner, name);
  const d = terminal
    ? await FakeDevice.openPaired(stack.baseUrl, paired.token)
    : await FakeDevice.connect(stack.baseUrl, paired.token);
  if (terminal) {
    d.send({
      type: "hello",
      protocolVersion: 1,
      resume: 1,
      controlTargets: 1,
      eventReceipts: 1,
      terminalOutput: 1,
      sessions: [],
      device: { name, platform: "linux" },
      runtimes: [{ id: "claude-code", installed: true, loggedIn: true, version: "2.1.336" }],
    });
    expect(await d.next((f) => f.type === "welcome")).toMatchObject({ terminalOutput: 1 });
    d.send({ type: "resume", sessions: [] });
    await d.next((f) => f.type === "resume.ack");
  }
  d.send({
    type: "projects.sync",
    projects: repos.map((r) => ({ localId: `lp_${r}`, name: r, gitRemote: null, defaultBranch: "main" })),
  });
  await d.next((f) => f.type === "projects.ack");
  d.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog from app.devices where id = $1", [paired.deviceId]);
    return (r.rows[0].runtime_catalog as unknown[]).length === 1;
  });
  const listed = (await ok(owner.request("GET", "/api/v1/projects"))).projects as Json[];
  const ids = Object.fromEntries(repos.map((r) => [r, listed.find((p) => p.name === r)!.id as string]));
  return { device: d, deviceId: paired.deviceId, ids };
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN, orgName: "Autofy Labs" }),
  );
  orgId = setup.organization.id;
  adminId = setup.user.id;
  ({ client: dana, userId: danaId } = await invite(stack, admin, "dana@example.test", "Dana", "developer"));
  ({ client: leo, userId: leoId } = await invite(stack, admin, "leo@example.test", "Leo", "developer"));
  ({ client: pia, userId: piaId } = await invite(stack, admin, "pia@example.test", "Pia", "developer"));
  ({ client: max, userId: maxId } = await invite(stack, admin, "max@example.test", "Max", "developer"));
  ({ client: eve, userId: eveId } = await invite(stack, admin, "eve@example.test", "Eve", "developer"));

  const laptop = await deviceWith(dana, "Dana's Laptop", ["api", "scratch"]);
  device = laptop.device;
  deviceId = laptop.deviceId;
  apiRepo = laptop.ids.api!;
  scratchRepo = laptop.ids.scratch!;
  for (const uid of [leoId, piaId, maxId]) await shareDevice(dana, deviceId, uid, "acceptEdits");

  // Payroll sits under a department whose name does not contain the project's, so a stray department name cannot
  // satisfy (or hide) the "never named" checks below.
  const finance = await ok(
    admin.request("POST", "/api/v1/units", { kind: "department", name: "Finance", parentId: null }),
  );
  financeId = finance.id as string;
  payroll = (
    await createTeamProject(stack, admin, {
      name: PAYROLL,
      parentId: finance.id,
      members: [{ userId: leoId }, { userId: piaId }, { userId: maxId }],
    })
  ).unitId;
  await linkRepo(stack, {
    organizationId: orgId,
    unitId: payroll,
    projectId: apiRepo,
    deviceId,
    linkedBy: adminId,
  });

  await grantWorkHost(stack, dana, {
    deviceId: deviceId,
    projectId: apiRepo,
    runtime: "claude-code",
    maxMode: "default",
  });
  leoSession = await startSession(leo, device, apiRepo, { title: "Payslip export" });
  maxSession = await startSession(max, device, apiRepo, { title: "Overtime rounding" });
  danaSession = await startSession(dana, device, scratchRepo, { title: "Scratch notes" });
  // D-12: Max leaves Payroll after creating his session; he keeps reading it (`creator_left`).
  await ok(admin.request("DELETE", `/api/v1/units/${payroll}/members/${maxId}`));

  // Organization B: Eve's own device, team project and session.
  orgB = await moveToOrgB(eveId);
  const eveLaptop = await deviceWith(eve, "Eve's Desktop", ["ledger"]);
  eveDevice = eveLaptop.device;
  eveProject = (await createTeamProject(stack, eve, { name: "Treasury", members: [{ userId: eveId }] }))
    .unitId;
  await linkRepo(stack, {
    organizationId: orgB,
    unitId: eveProject,
    projectId: eveLaptop.ids.ledger!,
    deviceId: eveLaptop.deviceId,
    linkedBy: eveId,
  });
  eveSession = await startSession(eve, eveDevice, eveLaptop.ids.ledger!, { title: "Ledger close" });
}, 240_000);

afterAll(async () => {
  try {
    await device?.close().catch(() => {});
    await eveDevice?.close().catch(() => {});
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

describe("the device list follows the live session audience", () => {
  async function projected(as: TestClient) {
    const { devices } = await ok(as.request("GET", "/api/v1/devices"));
    const card = (devices as Device[]).find((item) => item.id === deviceId);
    if (!card?.activeSessions) throw new Error("missing viewer-specific projection");
    const ids = card.activeSessions.map((session) => session.id);
    expect(card.activeSessionCount).toBe(ids.length);
    // Even the owner outside Payroll must get no project label or project identifier.
    for (const value of [PAYROLL, payroll, "Payslip export", "Overtime rounding", eveSession])
      expect(JSON.stringify(card)).not.toContain(value);
    return ids.sort();
  }

  it("preserves the owner's access and a departed creator's own session without widening either view", async () => {
    expect(await projected(dana)).toEqual([leoSession, maxSession, danaSession].sort());
    expect(await projected(max)).toEqual([maxSession, danaSession].sort());
    expect((await max.request("GET", `/api/v1/work-sessions/${leoSession}`)).status).toBe(404);
    expect((await max.request("GET", `/api/v1/work-sessions/${maxSession}`)).status).toBe(200);
  });

  it("removes linked sessions immediately on project loss and preserves personal device access", async () => {
    const all = [leoSession, maxSession, danaSession].sort();
    expect(await projected(pia)).toEqual(all);
    await ok(admin.request("DELETE", `/api/v1/units/${payroll}/members/${piaId}`));
    try {
      expect(await projected(pia)).toEqual([danaSession]);
      expect((await pia.request("GET", `/api/v1/work-sessions/${leoSession}`)).status).toBe(404);
    } finally {
      await ok(admin.request("POST", `/api/v1/units/${payroll}/members`, { userId: piaId, role: "member" }));
    }
    expect(await projected(pia)).toEqual(all);
  });

  it("intersects the project path's module policy for members and administrators on every list", async () => {
    const toggle = (enabled: boolean) =>
      admin.request("PUT", "/api/v1/module-access", {
        module: "work_zone",
        scopeUnitId: financeId,
        subject: { kind: "everyone" },
        enabled,
      });
    await ok(toggle(false));
    try {
      // The deny reaches the administrator on the linked resource's path. It also reaches
      // Pia as a member of that department, even on the device's personal repository.
      expect(await projected(admin)).toEqual([danaSession]);
      expect(await projected(pia)).toEqual([]);
      for (const as of [admin, pia]) {
        expect((await as.request("GET", `/api/v1/work-sessions/${leoSession}`)).status).toBe(404);
      }
      expect((await admin.request("GET", `/api/v1/work-sessions/${danaSession}`)).status).toBe(200);
      expect((await pia.request("GET", `/api/v1/work-sessions/${danaSession}`)).status).toBe(404);
    } finally {
      await ok(toggle(true));
    }
    expect(await projected(admin)).toContain(leoSession);
  });
});

// ---------------------------------------------------------------- Task 1: the team project per viewer (PD-04)

describe("the team project is named per viewer on the list and the detail (PD-02, PD-04)", () => {
  it("the device owner outside the project reads its sessions without the project's name or id (07.9 D-14 leak)", async () => {
    const body = await list(dana);
    for (const id of [leoSession, maxSession]) {
      const r = (body.sessions as Json[]).find((s) => s.id === id);
      expect(r, "the device owner reads the session (D-11)").toBeDefined();
      expect(r?.createdBy, "not her own session").not.toBe(danaId);
      expect(r?.teamProject, "list").toBeNull();
      expect(r?.teamProjectHidden, "list").toBe(true);
      const d = await detail(dana, id);
      expect(d.session.teamProject, "detail").toBeNull();
      expect(d.session.teamProjectHidden, "detail").toBe(true);
      // The whole serialized answer, not selected fields: a future field cannot slip the project through.
      for (const secret of [PAYROLL, payroll]) {
        expect(JSON.stringify(d), `detail carried "${secret}"`).not.toContain(secret);
      }
    }
    for (const secret of [PAYROLL, payroll]) {
      expect(JSON.stringify(body), `list carried "${secret}"`).not.toContain(secret);
    }
  });

  it("members and the admin read the project named, with no teamProjectHidden key", async () => {
    for (const [name, as] of [
      ["Leo", () => leo],
      ["Pia", () => pia],
      ["Víctor", () => admin],
    ] as const) {
      const r = await row(as(), leoSession);
      expect(r?.teamProject, name).toEqual({ id: payroll, name: PAYROLL });
      expect(r && "teamProjectHidden" in r, name).toBe(false);
      const d = await detail(as(), leoSession);
      expect(d.session.teamProject, name).toEqual({ id: payroll, name: PAYROLL });
      expect("teamProjectHidden" in d.session, name).toBe(false);
    }
  });

  it("the creator who left the project still reads it named on their own session (D-12)", async () => {
    const r = await row(max, maxSession);
    expect(r, "Max still reads his session").toBeDefined();
    expect(r?.teamProject).toEqual({ id: payroll, name: PAYROLL });
    expect(r && "teamProjectHidden" in r).toBe(false);
    const d = await detail(max, maxSession);
    expect(d.session.teamProject).toEqual({ id: payroll, name: PAYROLL });
    expect("teamProjectHidden" in d.session).toBe(false);
  });

  it("a personal session reads teamProject null and no teamProjectHidden key, for its owner and the admin", async () => {
    for (const [name, as] of [
      ["Dana", () => dana],
      ["Víctor", () => admin],
    ] as const) {
      const r = await row(as(), danaSession);
      expect(r?.teamProject, name).toBeNull();
      expect(r && "teamProjectHidden" in r, name).toBe(false);
      const d = await detail(as(), danaSession);
      expect(d.session.teamProject, name).toBeNull();
      expect("teamProjectHidden" in d.session, name).toBe(false);
    }
  });

  it("organization B reads its own sessions named for itself and nothing of organization A, and the reverse", async () => {
    const b = await list(eve);
    expect((b.sessions as Json[]).map((s) => s.id)).toEqual([eveSession]);
    expect((b.sessions as Json[])[0]?.teamProject).toEqual({ id: eveProject, name: "Treasury" });
    for (const secret of [PAYROLL, payroll, leoSession, maxSession, danaSession, orgId]) {
      expect(JSON.stringify(b), `B's list carried "${secret}"`).not.toContain(secret);
    }
    expect((await eve.request("GET", `/api/v1/work-sessions/${leoSession}`)).status).toBe(404);
    const a = await list(admin);
    for (const secret of ["Treasury", eveProject, eveSession, orgB]) {
      expect(JSON.stringify(a), `A's list carried "${secret}"`).not.toContain(secret);
    }
    expect((await admin.request("GET", `/api/v1/work-sessions/${eveSession}`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------- Task 3: what waits on the viewer (PD-05, D-05)

/** A socket on the API's realtime endpoint, as `as`, recording every frame. */
async function openSocket(as: TestClient) {
  const socket = new WebSocket(
    `${stack.baseUrl.replace("http", "ws")}/ws`,
    [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${await as.token()}`],
    { headers: { origin: WEB_ORIGIN } },
  );
  const frames: Json[] = [];
  socket.on("message", (m) => frames.push(JSON.parse(String(m)) as Json));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const sub = async (topic: string, afterSeq = 0) => {
    socket.send(JSON.stringify({ op: "sub", topic, afterSeq }));
    return eventually(async () =>
      frames.find((f) => (f.op === "subscribed" || f.op === "err") && f.topic === topic),
    );
  };
  return { socket, frames, sub };
}

describe("attention is decided per viewer on the list, the detail and each user: frame (PD-05, D-05)", () => {
  const NOTHING = { approval: false, lastTurnEndedAt: null };
  /** Leo's session on `api` (Payroll) for the attention cases; Pia, Dana and the admin also read it. */
  let attn: string;

  const attentionOf = async (as: TestClient, id: string) => {
    const r = await row(as, id);
    const d = await detail(as, id);
    expect(r?.attention, "the list and the detail agree").toEqual(d.session.attention);
    return d.session.attention as Json;
  };
  /** The completion time of the prompt whose body is `body`, as the detail reports it. */
  const endedAt = async (body: string) =>
    ((await detail(leo, attn)).prompts as Json[]).find((p) => p.body === body)?.completedAt as string;
  const idle = async (as: TestClient, id: string) =>
    eventually(async () => {
      const d = await detail(as, id);
      return d.session.status === "idle" && d.session.queuedCount === 0 && d.session.runningSince === null;
    });

  beforeAll(async () => {
    attn = await startSession(leo, device, apiRepo, { title: "Bonus run" });
  });

  it("with nothing pending and no finished turn, nothing waits on anyone", async () => {
    for (const [name, as] of [
      ["Leo", leo],
      ["Pia", pia],
      ["Dana", dana],
      ["Víctor", admin],
    ] as const) {
      expect(await attentionOf(as, attn), name).toEqual(NOTHING);
    }
  });

  it("a pending approval waits on the creator, the device owner and the admin, not on a fellow member; each user: frame carries its recipient's own", async () => {
    const leoSock = await openSocket(leo);
    const piaSock = await openSocket(pia);
    try {
      expect((await leoSock.sub(`user:${leoId}`)).op).toBe("subscribed");
      expect((await piaSock.sub(`user:${piaId}`)).op).toBe("subscribed");

      await ok(leo.request("POST", `/api/v1/work-sessions/${attn}/prompts`, { body: "Pay the bonuses" }));
      const cmd = await device.command("prompt", attn);
      device.ack(cmd.id);
      device.event(attn, { type: "prompt.started", promptId: cmd.payload.promptId });
      const approvalId = randomUUID();
      device.event(attn, {
        type: "approval.requested",
        approvalId,
        tool: "Edit",
        summary: "Edit src/bonus.ts",
        paths: ["src/bonus.ts"],
      });
      device.event(attn, { type: "session.state", status: "waiting_approval" });
      await eventually(async () =>
        ((await detail(leo, attn)).approvals as Json[]).some((a) => a.id === approvalId),
      );

      for (const [name, as] of [
        ["Leo (creator)", leo],
        ["Dana (device owner)", dana],
        ["Víctor (admin)", admin],
      ] as const) {
        // The turn is still running: it is not a finished turn.
        expect(await attentionOf(as, attn), name).toEqual({ approval: true, lastTurnEndedAt: null });
      }
      expect(await attentionOf(pia, attn), "Pia (a member who may not decide)").toEqual(NOTHING);

      // One delivery, two recipients, two different answers.
      const pendingFrames = (s: Awaited<ReturnType<typeof openSocket>>, topic: string) =>
        s.frames.filter(
          (f) =>
            f.topic === topic &&
            f.type === "work_session.updated" &&
            f.data?.id === attn &&
            f.data?.pendingApprovals > 0,
        );
      await eventually(async () => pendingFrames(leoSock, `user:${leoId}`).length > 0, 3000);
      await eventually(async () => pendingFrames(piaSock, `user:${piaId}`).length > 0, 3000);
      await sleep(200);
      for (const f of pendingFrames(leoSock, `user:${leoId}`)) expect(f.data.attention?.approval).toBe(true);
      for (const f of pendingFrames(piaSock, `user:${piaId}`)) expect(f.data.attention).toEqual(NOTHING);

      // Decided: nothing pending waits on anyone any more.
      await ok(
        leo.request("POST", `/api/v1/work-sessions/${attn}/approvals/${approvalId}`, { decision: "once" }),
      );
      for (const as of [leo, dana, admin, pia]) expect((await attentionOf(as, attn)).approval).toBe(false);

      // The turn ends: it ran Leo's prompt, so it waits on Leo only.
      device.event(attn, {
        type: "prompt.completed",
        promptId: cmd.payload.promptId,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      device.event(attn, { type: "session.state", status: "idle" });
      await idle(leo, attn);
    } finally {
      leoSock.socket.close();
      piaSock.socket.close();
    }
  });

  it("07.13-21: a sign-in request waits on the turn's asker alone, never on the device owner or the admin", async () => {
    // A session of its own, so Leo's last finished turn on `attn` stays the one the next case reads.
    const sig = await startSession(leo, device, apiRepo, { title: "Sign-in run" });
    await ok(leo.request("POST", `/api/v1/work-sessions/${sig}/prompts`, { body: "Read the PRs" }));
    const cmd = await device.command("prompt", sig);
    device.ack(cmd.id);
    device.event(sig, { type: "prompt.started", promptId: cmd.payload.promptId });
    const approvalId = randomUUID();
    device.event(sig, {
      type: "approval.requested",
      approvalId,
      tool: "mcp__ocw_browser__signin",
      summary: "Sign in to github.com:443: to read your pull requests",
      paths: [],
      browser: {
        kind: "signin",
        origin: "https://github.com:443",
        tool: "ocw_browser_signin",
        reason: "to read your pull requests",
      },
    });
    device.event(sig, { type: "session.state", status: "waiting_approval" });
    await eventually(async () =>
      ((await detail(leo, sig)).approvals as Json[]).some((a) => a.id === approvalId),
    );
    expect((await attentionOf(leo, sig)).approval, "Leo (asked the turn)").toBe(true);
    for (const [name, as] of [
      ["Dana (device owner)", dana],
      ["Víctor (admin)", admin],
      ["Pia (a member who may not decide)", pia],
    ] as const) {
      expect((await attentionOf(as, sig)).approval, name).toBe(false);
    }
    // The answer route agrees: the admin is refused, the asker answers.
    const refused = await admin.request("POST", `/api/v1/work-sessions/${sig}/approvals/${approvalId}`, {
      decision: "deny",
    });
    expect(refused.status).toBe(403);
    await ok(
      leo.request("POST", `/api/v1/work-sessions/${sig}/approvals/${approvalId}`, { decision: "deny" }),
    );
    for (const as of [leo, dana, admin]) expect((await attentionOf(as, sig)).approval).toBe(false);
    device.event(sig, {
      type: "prompt.completed",
      promptId: cmd.payload.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    device.event(sig, { type: "session.state", status: "idle" });
    await idle(leo, sig);
  });

  it("the last finished turn waits only on the author of its prompt; a queued or running prompt changes nothing", async () => {
    const leoEnded = await endedAt("Pay the bonuses");
    expect(leoEnded, "Leo's turn has a completion time").toEqual(expect.any(String));
    expect(await attentionOf(leo, attn)).toEqual({ approval: false, lastTurnEndedAt: leoEnded });
    for (const as of [pia, dana, admin]) expect(await attentionOf(as, attn)).toEqual(NOTHING);

    // Pia's prompt is dispatched, then running: still Leo's turn.
    await ok(pia.request("POST", `/api/v1/work-sessions/${attn}/prompts`, { body: "Check the totals" }));
    const cmd = await device.command("prompt", attn);
    device.ack(cmd.id);
    expect((await attentionOf(leo, attn)).lastTurnEndedAt).toBe(leoEnded);
    expect((await attentionOf(pia, attn)).lastTurnEndedAt).toBeNull();
    device.event(attn, { type: "prompt.started", promptId: cmd.payload.promptId });
    await eventually(async () => (await detail(pia, attn)).session.runningSince !== null);
    expect((await attentionOf(leo, attn)).lastTurnEndedAt).toBe(leoEnded);
    expect((await attentionOf(pia, attn)).lastTurnEndedAt).toBeNull();

    // It ends: now it waits on Pia and no longer on Leo.
    device.event(attn, {
      type: "prompt.completed",
      promptId: cmd.payload.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    device.event(attn, { type: "session.state", status: "idle" });
    await idle(pia, attn);
    const piaEnded = await endedAt("Check the totals");
    expect(piaEnded).toEqual(expect.any(String));
    expect(await attentionOf(pia, attn)).toEqual({ approval: false, lastTurnEndedAt: piaEnded });
    for (const as of [leo, dana, admin]) expect(await attentionOf(as, attn)).toEqual(NOTHING);
  });

  it("organization B reads attention on its own sessions only, and nothing of A's turns", async () => {
    const aTimes = ((await detail(leo, attn)).prompts as Json[]).map((p) => p.completedAt as string);
    await ok(
      eve.request("POST", `/api/v1/work-sessions/${eveSession}/prompts`, { body: "Close the ledger" }),
    );
    const cmd = await eveDevice.command("prompt", eveSession);
    eveDevice.ack(cmd.id);
    eveDevice.event(eveSession, { type: "prompt.started", promptId: cmd.payload.promptId });
    eveDevice.event(eveSession, {
      type: "prompt.completed",
      promptId: cmd.payload.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    eveDevice.event(eveSession, { type: "session.state", status: "idle" });
    await idle(eve, eveSession);
    const d = await detail(eve, eveSession);
    const eveEnded = (d.prompts as Json[]).find((p) => p.body === "Close the ledger")?.completedAt as string;
    const b = await list(eve);
    expect((b.sessions as Json[]).map((s) => s.id)).toEqual([eveSession]);
    expect((b.sessions as Json[])[0]?.attention).toEqual({ approval: false, lastTurnEndedAt: eveEnded });
    for (const secret of [leoId, piaId, attn, ...aTimes]) {
      expect(JSON.stringify(b), `B's list carried "${secret}"`).not.toContain(secret);
    }
    const a = await list(admin);
    for (const secret of [eveSession, eveEnded]) {
      expect(JSON.stringify(a), `A's list carried "${secret}"`).not.toContain(secret);
    }
  });
});

// ---------------------------------------------------------------- 07.10-07: every other session surface (HI-01)

/** The per-viewer keys no write answer carries (they are shaped only on the list, the detail and `user:`). */
const PER_VIEWER = ["teamProject", "teamProjectHidden", "attention", "canRename", "canArchive"] as const;

describe("the visibility panel and the write answers never name a project the viewer can't open (HI-01, T-07.10-02-05)", () => {
  /** A team assigned to Payroll, whose only member is Tom (not a direct Payroll member). */
  const TEAM = "Ledgerline";
  let team: string;
  let tomId: string;
  /** Leo's session on `api` (Payroll, on Dana's device), visible to Ledgerline only. */
  let probe: string;
  /** The answer of the POST that created it. */
  let created: Json;

  const panel = async (as: TestClient, id: string) =>
    (await ok(as.request("GET", `/api/v1/work-sessions/${id}/visibility`))) as Json;

  beforeAll(async () => {
    ({ userId: tomId } = await invite(stack, admin, "tom@example.test", "Tom", "developer"));
    team = (
      await ok(admin.request("POST", "/api/v1/units", { kind: "team", name: TEAM, parentId: financeId }))
    ).id as string;
    await ok(admin.request("POST", `/api/v1/units/${team}/members`, { userId: tomId, role: "member" }));
    await ok(admin.request("POST", `/api/v1/work-projects/${payroll}/teams`, { unitId: team }));

    // The POST answer is kept (asserted below); then the session is brought to idle as `startSession` does.
    created = await ok(
      leo.request("POST", "/api/v1/work-sessions", { projectId: apiRepo, title: "Quarter audit" }),
    );
    probe = created.id as string;
    const start = await device.command("session.start", probe);
    device.ack(start.id);
    device.event(probe, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: `rt-${probe}`,
      model: "claude-opus-5-5",
      permissionMode: "default",
    });
    device.event(probe, { type: "session.state", status: "idle" });
    await eventually(async () => (await detail(leo, probe)).session.status === "idle");
    await setAudience(leo, probe, { kind: "teams", teamIds: [team] });
  });

  it("the device owner outside the project reads the panel's hidden form: no project id, name, default, teams or team reasons", async () => {
    const v = await panel(dana, probe);
    expect(v.project).toEqual({ kind: "hidden" });
    expect(v.projectDefault).toBeNull();
    expect(v.teams).toEqual([]);
    expect(v.people).toEqual([]);
    // Still a useful, truthful panel: the audience kind, the owner, who can see it and why, who always sees it.
    expect(v.kind).toBe("teams");
    expect(v.owner).toMatchObject({ userId: leoId, name: "Leo" });
    const tom = (v.viewers.people as Json[]).find((p) => p.userId === tomId);
    expect(tom, "Tom sees it through the team").toMatchObject({ reason: "team", via: null });
    expect(v.alwaysVisible.deviceOwner).toMatchObject({ userId: danaId, isViewer: true });
    expect(v.viewerCan.change).toBe(false);
    // The whole serialized answer, not selected fields.
    for (const secret of [PAYROLL, payroll, TEAM, team]) {
      expect(JSON.stringify(v), `the panel carried "${secret}"`).not.toContain(secret);
    }
  });

  it("the creator and the admin read it named, with the project's teams and the team each viewer comes through", async () => {
    for (const [name, as] of [
      ["Leo (creator)", () => leo],
      ["Víctor (admin)", () => admin],
    ] as const) {
      const v = await panel(as(), probe);
      expect(v.project, name).toEqual({ kind: "team", id: payroll, name: PAYROLL });
      expect(v.projectDefault, name).not.toBeNull();
      expect(
        (v.teams as Json[]).find((t) => t.id === team),
        name,
      ).toMatchObject({ name: TEAM, selected: true, active: true });
      const tom = (v.viewers.people as Json[]).find((p) => p.userId === tomId);
      expect(tom?.via, name).toEqual({ id: team, name: TEAM });
    }
  });

  it("organization B gets a 404 for A's panel, and A for B's", async () => {
    expect((await eve.request("GET", `/api/v1/work-sessions/${probe}/visibility`)).status).toBe(404);
    expect((await admin.request("GET", `/api/v1/work-sessions/${eveSession}/visibility`)).status).toBe(404);
  });

  it("the last turn counts only within the client's 24 h window; an older one is not read (LO-01)", async () => {
    await ok(leo.request("POST", `/api/v1/work-sessions/${probe}/prompts`, { body: "Audit the quarter" }));
    const cmd = await device.command("prompt", probe);
    device.ack(cmd.id);
    device.event(probe, { type: "prompt.started", promptId: cmd.payload.promptId });
    device.event(probe, {
      type: "prompt.completed",
      promptId: cmd.payload.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    device.event(probe, { type: "session.state", status: "idle" });
    await eventually(async () => {
      const d = await detail(leo, probe);
      return d.session.status === "idle" && d.session.queuedCount === 0 && d.session.runningSince === null;
    });
    const ended = ((await detail(leo, probe)).prompts as Json[]).find((p) => p.body === "Audit the quarter")
      ?.completedAt as string;
    expect(ended).toEqual(expect.any(String));
    expect((await row(leo, probe))?.attention).toEqual({ approval: false, lastTurnEndedAt: ended });

    // The same turn, ended 25 h ago: outside the window the client acts on, so it is no longer read at all.
    await su.query(
      "update app.work_prompts set completed_at = now() - interval '25 hours' where work_session_id = $1",
      [probe],
    );
    expect((await row(leo, probe))?.attention).toEqual({ approval: false, lastTurnEndedAt: null });
    expect((await detail(leo, probe)).session.attention).toEqual({ approval: false, lastTurnEndedAt: null });
  });

  it("POST /work-sessions, the settings PATCH and /controls answer with no per-viewer field and no project name", async () => {
    const patched = await ok(
      leo.request("PATCH", `/api/v1/work-sessions/${probe}/settings`, { model: "sonnet" }),
    );
    const answers: Array<[string, Json]> = [
      ["POST /work-sessions", created],
      ["PATCH /settings", patched],
      ["GET /controls (Leo)", await ok(leo.request("GET", `/api/v1/work-sessions/${probe}/controls`))],
      ["GET /controls (Dana)", await ok(dana.request("GET", `/api/v1/work-sessions/${probe}/controls`))],
    ];
    for (const [name, body] of answers) {
      for (const k of PER_VIEWER) expect(Object.keys(body), `${name} carried ${k}`).not.toContain(k);
      for (const secret of [PAYROLL, payroll]) {
        expect(JSON.stringify(body), `${name} carried "${secret}"`).not.toContain(secret);
      }
    }
  });

  it("a stored ws: snapshot written before 07.10 (it names the project) replays from seq 0 without its per-viewer fields (LO-02)", async () => {
    // A pre-07.10 `work_session.updated` payload: the session as its creator reads it, project named.
    const named = (await detail(leo, probe)).session as Json;
    expect(named.teamProject).toEqual({ id: payroll, name: PAYROLL });
    const stored = await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      stack.built.core.realtime.appendEvent(tx, `ws:${probe}`, "work_session.updated", named),
    );
    const row = await su.query("select payload from app.stream_events where stream_id = $1 and seq = $2", [
      `ws:${probe}`,
      stored,
    ]);
    expect(row.rows[0]?.payload.teamProject, "the stored frame names the project").toEqual({
      id: payroll,
      name: PAYROLL,
    });

    for (const [name, as] of [
      ["Dana (device owner)", dana],
      ["Leo (creator)", leo],
    ] as const) {
      const s = await openSocket(as);
      try {
        expect((await s.sub(`ws:${probe}`)).op, name).toBe("subscribed");
        const replayed = s.frames.filter(
          (f) => f.topic === `ws:${probe}` && f.type === "work_session.updated" && f.seq === stored,
        );
        expect(replayed, `${name}: the stored frame is replayed`).toHaveLength(1);
        for (const k of PER_VIEWER) expect(Object.keys(replayed[0]!.data), `${name}: ${k}`).not.toContain(k);
        // The rest of the snapshot is replayed as stored.
        expect(replayed[0]!.data).toMatchObject({ id: probe, title: "Quarter audit" });
        for (const secret of [PAYROLL, payroll]) {
          expect(JSON.stringify(s.frames), `${name}'s replay carried "${secret}"`).not.toContain(secret);
        }
      } finally {
        s.socket.close();
      }
    }
  });
});

describe("live access changes on a signed session", () => {
  const root = "/api/v1/work-sessions";
  const title = "Shared delivery sample";
  const branch = "private-review-only";
  const path = "review/heldfile.ts";
  const hidden = ["privateoutput", "privateapproval", "privatepreview", "privatepatch", path, branch];
  const assertMasked = (value: unknown) => {
    const rendered = JSON.stringify(value);
    for (const marker of hidden) expect(rendered.includes(marker)).toBe(false);
  };
  const search = async (as: TestClient, query: string) =>
    WorkHistoryPage.parse(await ok(as.request("GET", `${root}/history?q=${query}`)));
  const remove = (id: string) => ok(admin.request("DELETE", `/api/v1/permission-rules/${id}`));

  it("projects the old cursor, fresh reads and live updates for the current reader", async () => {
    const id = await startSession(leo, device, apiRepo, { title, visibility: { kind: "project" } });
    const topic = `ws:${id}`;
    const url = `${root}/${id}`;
    const user = `user:${piaId}`;
    const reader = await openSocket(pia);
    const other = await openSocket(leo);
    const rules = await grantSessionActions(admin, piaId, [G.DIFF_VIEW], payroll);
    const ownerRules = await grantSessionActions(admin, leoId, [G.DIFF_VIEW], payroll);
    let readerGrant = rules.get(G.DIFF_VIEW);
    try {
      expect((await other.sub(`user:${leoId}`)).op).toBe("subscribed");
      const response = leo.request("GET", `${url}/diff`);
      const cmd = await device.command("diff.request", id);
      const files = [{ path, status: "modified", additions: 271, deletions: 8 }];
      device.send({
        type: "diff.result",
        requestId: cmd.id,
        sessionId: id,
        files,
        patch: "+privatepatch",
        branch,
      });
      device.ack(cmd.id);
      expect((await response).status).toBe(200);
      const privateFrame = await eventually(async () =>
        other.frames.find((f) => f.type === EventTypes.workSessionChanges && f.data?.sessionId === id),
      );
      expect(privateFrame.data).toMatchObject({ files, branch });
      expect("patch" in privateFrame.data).toBe(false);
      const before = await sessionView(pia, id);
      expect(before.session).toMatchObject({ branch, diffStat: { files: 1, additions: 271, deletions: 8 } });
      expect(before.viewerCan).toContain(G.DIFF_VIEW);
      expect((await search(pia, "delivery")).items.some((hit) => hit.sessionId === id)).toBe(true);

      // An older server persisted these payloads between the authorized history read and subscription.
      const { core } = stack.built;
      const at = new Date().toISOString();
      const text = "**deliveryresult**";
      const stored = await core.db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
        const add = (event: object) =>
          core.realtime.appendEvent(tx, topic, EventTypes.workSessionEvent, { at, event });
        const seq = await core.realtime.appendEvent(tx, topic, EventTypes.workSessionChanges, {
          files,
          branch,
          patch: "privatepatch",
        });
        await core.realtime.appendEvent(tx, topic, EventTypes.workSessionUpdated, before.session);
        await add({ type: "tool.started", toolUseId: path, name: "Bash", summary: path });
        await add({
          type: "tool.completed",
          toolUseId: path,
          ok: true,
          summary: path,
          output: "privateoutput",
        });
        await add({ type: "runtime.raw", rawType: "privatepreview", data: { thumbnail: "privatepreview" } });
        await add({
          type: "approval.requested",
          approvalId: randomUUID(),
          summary: "privateapproval",
          tool: "Edit",
          paths: [path],
        });
        await add({ type: "assistant.message", messageId: randomUUID(), text });
        return seq;
      });

      // Pause the next real detail after its first read decision. The ordinary permission route
      // changes only DIFF_VIEW while that response is still being assembled.
      const rt = core.realtime;
      const lastSeq = rt.lastSeq.bind(rt);
      const spy = vi.spyOn(rt, "lastSeq").mockImplementation(async (tx, key) => {
        const cut = await lastSeq(tx, key);
        if (key === topic && readerGrant) {
          const rule = readerGrant;
          readerGrant = undefined;
          await remove(rule);
        }
        return cut;
      });
      const after = await sessionView(pia, id).finally(() => spy.mockRestore());
      expect(readerGrant).toBeUndefined();
      expect(after.viewerCan).not.toContain(G.DIFF_VIEW);
      expect(after.viewerCan).toContain(G.PROMPT);
      expect(after.session).toMatchObject({ branch: null, diffStat: null });
      const listed = await row(pia, id);
      expect(listed).toMatchObject({ branch: null, diffStat: null });
      await settled(stack, orgId);
      expect((await reader.sub(user)).op).toBe("subscribed");
      expect((await reader.sub(topic, before.lastSeq)).op).toBe("subscribed");
      const replay = reader.frames.filter((f) => f.topic === topic && f.op === "ev");
      expect(replay.find((f) => f.seq === stored)?.data).toEqual({ invalidated: true });
      const event = (type: string) => replay.find((f) => f.data?.event?.type === type)?.data.event;
      expect(event("tool.started")).toMatchObject({ name: "Bash", summary: "Tool started" });
      expect(event("tool.completed")).toMatchObject({ ok: true, summary: "Tool completed" });
      expect(event("approval.requested")).toMatchObject({ tool: "a tool", paths: [] });
      expect(event("assistant.message")?.text).toBe(text);
      expect(replay.find((f) => f.type === EventTypes.workSessionUpdated)?.data).toMatchObject({
        branch: null,
        diffStat: null,
      });
      const result = await search(pia, "deliveryresult");
      const cursor = result.items.find((hit) => hit.sessionId === id)?.cursor;
      expect(cursor).toBeDefined();
      const page = WorkTranscriptPage.parse(
        await ok(pia.request("GET", `${url}/transcript?before=${cursor}`)),
      );
      expect(page.items.some((r) => r.kind === "event" && r.event.type === "tool.completed")).toBe(true);
      for (const marker of hidden) expect((await search(pia, encodeURIComponent(marker))).items).toEqual([]);

      expect((await pia.request("GET", `${url}/diff`)).status).toBe(404);
      await eventually(async () => reader.frames.find((f) => f.type === EventTypes.permissionDenied));
      await ok(leo.request("PATCH", url, { title: "Shared update" }));
      const update = await eventually(async () =>
        reader.frames.find(
          (f) =>
            f.topic === user && f.type === EventTypes.workSessionUpdated && f.data?.title === "Shared update",
        ),
      );
      expect(update.data).toMatchObject({ id, branch: null, diffStat: null });
      expect((await sessionView(leo, id)).session.branch).toBe(branch);
      expect(other.frames.some((f) => f.type === EventTypes.permissionDenied)).toBe(false);
      assertMasked([listed, after, page, result, reader.frames]);
      expect(reader.frames.some((f) => f.op === "revoked")).toBe(false);

      await setAudience(leo, id, { kind: "owner" });
      await eventually(async () => reader.frames.find((f) => f.op === "revoked" && f.topic === topic));
      for (const client of [pia, max, eve]) {
        const refused = await openSocket(client);
        try {
          expect((await refused.sub(topic, before.lastSeq)).op).toBe("err");
          expect(refused.frames.some((f) => f.op === "ev")).toBe(false);
          const responses = await Promise.all(
            [url, `${url}/transcript?before=${cursor}`, `${url}/diff`].map((target) =>
              client.request("GET", target),
            ),
          );
          expect(responses.map((r) => r.status)).toEqual([404, 404, 404]);
          expect((await search(client, "deliveryresult")).items).toEqual([]);
          const denied = [refused.frames, ...responses.map((r) => r.body)];
          assertMasked(denied);
          for (const label of [text, title, "Shared update"])
            expect(JSON.stringify(denied).includes(label)).toBe(false);
        } finally {
          refused.socket.close();
        }
      }
    } finally {
      reader.socket.close();
      other.socket.close();
      if (readerGrant) await remove(readerGrant);
      await remove(ownerRules.get(G.DIFF_VIEW)!);
    }
  });

  it("rechecks a held typed terminal frame for each live reader and never replays it", async () => {
    const { device: peer, deviceId, ids } = await deviceWith(leo, "Terminal host", ["terminal"], true);
    const projectId = ids.terminal!;
    const ownerRules = await grantSessionActions(admin, leoId, [G.TERMINAL_VIEW], payroll);
    const readerRules = await grantSessionActions(admin, piaId, [G.TERMINAL_VIEW], payroll);
    let rule = readerRules.get(G.TERMINAL_VIEW);
    const owner = await openSocket(leo);
    const reader = await openSocket(pia);
    const replay = await openSocket(pia);
    const rt = stack.built.core.realtime;
    const publish = rt.publishEphemeral.bind(rt);
    const held = Promise.withResolvers<void>();
    let waiting = false;
    const terminal = EphemeralTypes.workSessionTerminal;
    const spy = vi.spyOn(rt, "publishEphemeral").mockImplementation(async (key, type, data) => {
      if (type === terminal && WorkSessionTerminal.parse(data).offset > 0) {
        waiting = true;
        await held.promise;
      }
      return publish(key, type, data);
    });
    try {
      await linkRepo(stack, {
        organizationId: orgId,
        unitId: payroll,
        deviceId,
        projectId,
        linkedBy: adminId,
      });
      const id = await startSession(leo, peer, projectId, { visibility: { kind: "project" } });
      const topic = `ws:${id}`;
      const promptId = await submitPrompt(leo, id);
      const cmd = await peer.command("prompt", id);
      const { attemptId } = PromptControlTarget.parse(cmd.payload.controlTarget);
      const command = { commandId: randomUUID(), attemptId, origin: "claude-code" };
      peer.ack(cmd.id);
      peer.event(id, { type: "prompt.started", promptId });
      await deviceBarrier(peer);
      const before = await sessionView(pia, id);
      expect(before.viewerCan).toContain(G.TERMINAL_VIEW);
      for (const observer of [owner, reader])
        expect((await observer.sub(topic, before.lastSeq)).op).toBe("subscribed");
      const output = (observer: typeof owner) =>
        observer.frames
          .filter((f) => f.op === "eph" && f.type === terminal && f.topic === topic)
          .map((f) => WorkSessionTerminal.parse(f.data));
      const chunk = (text: string, offset: number) => {
        const body = { ...command, stream: "stdout", offset, text, truncated: false };
        peer.send({ type: "event", sessionId: id, event: { type: "command.output", ...body } });
        return { ...body, sessionId: id };
      };
      peer.event(id, { type: "command.started", ...command, summary: "privateoutput" });
      await deviceBarrier(peer);
      const first = chunk("first", 0);
      await eventually(async () => output(owner).length === 1 && output(reader).length === 1);
      expect(output(reader)).toEqual([first]);
      const second = chunk("privateoutput", Buffer.byteLength(first.text));
      await eventually(async () => waiting);
      await remove(rule!);
      rule = undefined;
      expect((await sessionView(pia, id)).viewerCan).not.toContain(G.TERMINAL_VIEW);
      held.resolve();
      peer.event(id, { type: "command.completed", ...command, exitCode: 0 });
      peer.event(id, { type: "assistant.thinking", promptId, text: "Checking the result" });
      peer.event(id, { type: "assistant.message", messageId: randomUUID(), text: "**Still shared**" });
      await deviceBarrier(peer);
      await eventually(async () => output(owner).length === 2);
      expect((await replay.sub(topic, before.lastSeq)).op).toBe("subscribed");
      for (const observer of [owner, reader, replay]) {
        const events = () =>
          observer.frames.filter((f) => f.type === EventTypes.workSessionEvent).map((f) => f.data.event);
        await eventually(async () => events().some((e) => e?.text === "**Still shared**"));
        expect(events().some((e) => e?.text === "Checking the result")).toBe(true);
        expect(events().some((e) => e?.type === "command.completed")).toBe(true);
        assertMasked(events());
      }
      expect(output(owner)).toEqual([first, second]);
      expect(output(reader)).toEqual([first]);
      expect(output(replay)).toEqual([]);
      assertMasked([reader.frames, replay.frames, await sessionView(pia, id)]);
    } finally {
      held.resolve();
      spy.mockRestore();
      for (const observer of [owner, reader, replay]) observer.socket.close();
      await peer.close();
      if (rule) await remove(rule);
      await remove(ownerRules.get(G.TERMINAL_VIEW)!);
    }
  });
});

// ---------------------------------------------------------------- 07.13.1.1.2: canArchive per viewer (D-05)

describe("each viewer's surfaces say whether they may archive (07.13.1.1.2 D-05)", () => {
  it("the list, the detail and the user: frames carry canArchive = the archive decision; ws: never does", async () => {
    const id = await startSession(leo, device, apiRepo, { title: "Who may archive" });
    expect((await row(leo, id))?.canArchive, "Leo (creator) list").toBe(true);
    expect((await detail(leo, id)).session.canArchive, "Leo (creator) detail").toBe(true);
    expect((await row(admin, id))?.canArchive, "Víctor (admin) list").toBe(true);

    // Pia reads the session (a Payroll member); a deny rule takes `work_session.archive` from her.
    await ok(
      admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: piaId,
        permission: "work_session.archive",
        effect: "deny",
      }),
    );
    expect((await row(pia, id))?.canArchive, "Pia list").toBe(false);
    expect((await detail(pia, id)).session.canArchive, "Pia detail").toBe(false);

    const leoSock = await openSocket(leo);
    const piaSock = await openSocket(pia);
    try {
      expect((await leoSock.sub(`user:${leoId}`)).op).toBe("subscribed");
      expect((await piaSock.sub(`user:${piaId}`)).op).toBe("subscribed");
      await ok(leo.request("PATCH", `/api/v1/work-sessions/${id}`, { title: "Archive frames" }));
      const framesOf = (s: Awaited<ReturnType<typeof openSocket>>, topic: string) =>
        s.frames.filter(
          (f) => f.topic === topic && f.type === "work_session.updated" && f.data?.title === "Archive frames",
        );
      await eventually(async () => framesOf(leoSock, `user:${leoId}`).length > 0, 3000);
      await eventually(async () => framesOf(piaSock, `user:${piaId}`).length > 0, 3000);
      for (const f of framesOf(leoSock, `user:${leoId}`)) expect(f.data.canArchive).toBe(true);
      for (const f of framesOf(piaSock, `user:${piaId}`)) expect(f.data.canArchive).toBe(false);
    } finally {
      leoSock.socket.close();
      piaSock.socket.close();
    }
    const ws = await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'work_session.updated'",
      [`ws:${id}`],
    );
    for (const r of ws.rows) expect(Object.keys(r.payload as Json)).not.toContain("canArchive");

    await ok(leo.request("POST", `/api/v1/work-sessions/${id}/archive`));
    for (const [name, as] of [
      ["Leo", leo],
      ["Víctor", admin],
      ["Pia", pia],
    ] as const) {
      const archived = (
        (await ok(as.request("GET", "/api/v1/work-sessions?archived=1"))).sessions as Json[]
      ).find((s) => s.id === id);
      expect(archived?.canArchive, `${name} (archived)`).toBe(false);
    }
  });
});
