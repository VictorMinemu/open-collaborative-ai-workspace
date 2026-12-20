import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice, rotateTestDevice } from "../../testing-device";
import { pairSignedDevice, type SignedTestDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { invite, startSession } from "../../testing-workzone";
import { WORK_LEASE_CHANNEL } from "../work-browser/lease";
import { sealWorkSignIn } from "../work-browser/signins";

let stack: DeviceReplicas;
let db: pg.Client;
let operator: TestClient;
let member: TestClient;
let team: string;
const opened = new Set<FakeDevice>();
const origin = "http://127.0.0.1:4300";
const site = "127.0.0.1";

// Each group fits the real per-owner approval and IP start limits.
// Install a fresh pair of replicas and a fresh, disposable tenant per group.
function replicas() {
  beforeAll(async () => {
    stack = await startDeviceReplicas();
    db = new pg.Client({ connectionString: stack.db.superuserUrl });
    await db.connect();
    operator = new TestClient(stack.baseUrl);
    expect(
      (
        await operator.request("POST", "/api/v1/setup", {
          token: TEST_SETUP_TOKEN,
          name: "Operator",
          email: "operator@example.test",
          password: "a-test-only-password",
          orgName: "Late device results",
        })
      ).status,
    ).toBe(200);
    expect((await operator.request("PUT", "/api/v1/work-zone-policy", { allowBrowser: true })).status).toBe(
      200,
    );
    const invitee = await invite(stack, operator, "member@example.test", "Member", "developer");
    member = invitee.client;
    const unit = async (kind: string, name: string, parentId: string | null) => {
      const response = await operator.request("POST", "/api/v1/units", { kind, name, parentId });
      expect(response.status).toBe(200);
      return response.body!.id as string;
    };
    team = await unit("team", "Reliability", await unit("department", "Engineering", null));
    expect(
      (await operator.request("POST", `/api/v1/units/${team}/members`, { userId: invitee.userId })).status,
    ).toBe(200);
  }, 180_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([...opened].map((c) => c.close()));
    opened.clear();
  });
  afterAll(async () => {
    try {
      await db?.end();
    } finally {
      await stack?.stop();
    }
  });
}

async function connect(who: SignedTestDevice, service = false, base = stack.peer.baseUrl) {
  const { token } = await stack.built.core.identity.signDeviceAccessToken(who.claims);
  const d = await FakeDevice.openSigned(base, token, who);
  opened.add(d);
  d.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    eventReceipts: 1,
    device: { name: "Authority fixture", platform: "linux", host: service ? "service" : "desktop" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    ...(service
      ? { projectCreate: { version: 1, root: true, clone: false } }
      : { browser: { version: 1, optIn: true } }),
  });
  await d.next((f) => f.type === "welcome");
  d.send({ type: "resume", sessions: [] });
  await d.next((f) => f.type === "resume.ack");
  const requestId = randomUUID();
  d.send({ type: "drain", requestId });
  const reply = await d.next((f) => f.type === "drain.ack");
  expect(reply.type === "drain.ack" && reply.requestId === requestId).toBe(true);
  return d;
}

/** A real approval on the other replica. Suppress that device's wakeup only.
 * Reconciliation may also close its old socket during the pause. */
async function replace(who: SignedTestDevice, service = false, rotate = false) {
  const bus = stack.built.core.bus;
  const publish = bus.publish.bind(bus);
  let dropped = 0;
  const mute = vi.spyOn(bus, "publish").mockImplementation((channel, payload) => {
    if (channel === `ocw:device:${who.claims.deviceId}`) {
      dropped++;
      return Promise.resolve();
    }
    return publish(channel, payload);
  });
  try {
    const fresh = rotate
      ? (await rotateTestDevice(stack, who)).signed
      : await pairSignedDevice(stack, service ? operator : member, {
          intent: "replace_lost_key",
          deviceId: who.claims.deviceId,
        });
    expect(fresh.claims.generation).toBe(who.claims.generation + 1);
    const active = await connect(fresh, service, stack.baseUrl);
    expect(dropped).toBeGreaterThan(0);
    return active;
  } finally {
    mute.mockRestore();
  }
}

async function workingTurn() {
  const who = await pairSignedDevice(stack, member);
  const d = await connect(who);
  const { deviceId, organizationId } = who.claims;
  d.send({
    type: "projects.sync",
    projects: [{ localId: "repo", name: "Review repo", gitRemote: null, defaultBranch: "main" }],
  });
  await d.next((f) => f.type === "projects.ack");
  const project = (await db.query("select id from app.projects where device_id=$1", [deviceId])).rows[0];
  const sessionId = await startSession(member, d, project.id);
  const response = await member.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
    body: "Review current state",
  });
  expect(response.status).toBe(200);
  const promptId = response.body!.id as string;
  const prompt = await d.command("prompt", sessionId);
  d.ack(prompt.id);
  d.event(sessionId, { type: "prompt.started", promptId });
  await eventually(
    async () =>
      (await db.query("select status from app.work_prompts where id=$1", [promptId])).rows[0].status ===
      "running",
  );
  const userId = who.ownerUserId;
  const core = stack.built.core;
  const sealed = await core.db.withTenant({ organizationId, userId }, (tx) =>
    sealWorkSignIn(tx, core, {
      userId,
      origin,
      rawState: JSON.stringify({
        cookies: [
          {
            name: "sid",
            value: randomUUID(),
            domain: site,
            path: "/",
            expires: 2_000_000_000,
            httpOnly: true,
            secure: false,
            sameSite: "Lax",
          },
        ],
        origins: [],
      }),
      device: { deviceId, sessionId },
    }),
  );
  if (!sealed) throw new Error("Fixture not sealed");
  const read = async () =>
    (
      await db.query(
        `select
    s.title as title,p.title_renamed_at is not null as renamed,s.settled_at is not null as settled,
    exists(select from app.work_browsers where work_session_id=s.id and signin_id=$3) as loaded,
    (select count(*)::int from app.audit_events where session_id=s.id::text and action='work_browser.signin_loaded') as loads,
    (select count(*)::int from app.audit_events where resource_id=s.id::text and action='work_session.renamed') as renames,
    (select count(*)::int from app.audit_events where resource_id=s.id::text and action='work_session.settled') as settlements
    from app.work_sessions s join app.work_prompts p on p.work_session_id=s.id where s.id=$1 and p.id=$2`,
        [sessionId, promptId, sealed.signinId],
      )
    ).rows[0];
  const send = (kind: Action) => {
    const requestId = randomUUID();
    const extra =
      kind === "session.rename"
        ? { title: "Review active device" }
        : kind === "browser.signin.load"
          ? { origin }
          : {};
    d.send({ type: kind, requestId, sessionId, promptId, ...extra });
    return requestId;
  };
  return { who, d, read, send, signinId: sealed.signinId };
}

const actions = ["session.rename", "session.settle", "browser.signin.load"] as const;
type Action = (typeof actions)[number];

// Delay exactly one handler, never a database transaction. Other queries on the
// same Fastify instance (renewal, idle reconciliation) must remain independent.
type Pause = "dispatch" | "firstCommit" | "secondCommit" | "announcement";
function gate(phase: Pause) {
  const active = new AsyncLocalStorage<true>();
  const core = stack.peer.built.core;
  const unlock = Promise.withResolvers<void>();
  let paused = false,
    returned = false;
  const wait = async (at: Pause) => {
    if (at !== phase || paused) return;
    paused = true;
    await unlock.promise;
  };
  let commits = 0;
  const original = core.db.withTenant.bind(core.db);
  const dbSpy = vi.spyOn(core.db, "withTenant").mockImplementation(async (...args) => {
    const value = await original(...args);
    if (active.getStore()) await wait(++commits === 1 ? "firstCommit" : "secondCommit");
    return value;
  });
  const publish = core.bus.publish.bind(core.bus);
  const busSpy = vi.spyOn(core.bus, "publish").mockImplementation(async (channel, payload) => {
    await publish(channel, payload);
    if (active.getStore() && channel === WORK_LEASE_CHANNEL) await wait("announcement");
  });
  const run = async (callback: () => Promise<void>) => {
    try {
      await wait("dispatch");
      await active.run(true, callback);
    } finally {
      returned = true;
    }
  };
  const release = () => unlock.resolve();
  return {
    run,
    release,
    async ready() {
      await eventually(async () => paused, 5000);
    },
    async finish() {
      release();
      try {
        if (paused) await eventually(async () => returned, 5000);
      } finally {
        busSpy.mockRestore();
        dbSpy.mockRestore();
        active.disable();
      }
    },
  };
}

function pauseRequest(action: Action, phase: Pause) {
  const hub = stack.peer.built.deviceHub;
  const gateForCall = gate(phase);
  if (action === "browser.signin.load") {
    const browser = hub.browserHandler!;
    const call = browser.onSignInLoad!.bind(browser);
    vi.spyOn(browser, "onSignInLoad").mockImplementationOnce((...args) =>
      gateForCall.run(() => call(...args)),
    );
  } else {
    const tools = hub.sessionToolHandler!;
    if (action === "session.rename") {
      const call = tools.onSessionRename!.bind(tools);
      vi.spyOn(tools, "onSessionRename").mockImplementationOnce((...args) =>
        gateForCall.run(() => call(...args)),
      );
    } else {
      const call = tools.onSessionSettle!.bind(tools);
      vi.spyOn(tools, "onSessionSettle").mockImplementationOnce((...args) =>
        gateForCall.run(() => call(...args)),
      );
    }
  }
  return gateForCall;
}

function outcome(action: Action) {
  if (action === "session.rename") return { renamed: true, title: "Review active device", renames: 1 };
  if (action === "session.settle") return { settled: true, settlements: 1 };
  return { loaded: true, loads: 1 };
}

function hasReply(d: FakeDevice, id: string) {
  return d.frames.some((f) => "requestId" in f && f.requestId === id);
}

describe("live and delayed session tools", () => {
  replicas();
  it("executes each current request once on the admitted signed socket", async () => {
    const t = await workingTurn();
    for (const action of actions) {
      const requestId = t.send(action);
      const response = await t.d.next((f) => "requestId" in f && f.requestId === requestId);
      const result = "result" in response ? response.result : null;
      const ok = !!result && typeof result === "object" && "ok" in result && result.ok === true;
      const reason =
        result && typeof result === "object" && "reason" in result && typeof result.reason === "string"
          ? result.reason
          : "missing";
      expect(ok, `${action} ${ok ? "ok" : reason}`).toBe(true);
      expect(await t.read()).toMatchObject(outcome(action));
    }
  });

  it.each(["session.rename", "session.settle"] as const)("refuses %s delayed before a write", (action) =>
    stale(action, "dispatch"),
  );
});

describe("interrupted sign-in loads", () => {
  replicas();
  it.each(["dispatch", "firstCommit"] as const)("refuses a sign-in after %s", (phase) =>
    stale("browser.signin.load", phase),
  );
});

async function stale(action: Action, phase: Pause, rotate = false) {
  const t = await workingTurn();
  const before = await t.read();
  const pause = pauseRequest(action, phase);
  const replies = vi.spyOn(stack.peer.built.deviceHub, "replyOn");
  const id = t.send(action);
  let replacement: FakeDevice;
  try {
    await pause.ready();
    replacement = await replace(t.who, false, rotate);
  } finally {
    await pause.finish();
  }
  expect(await t.read()).toEqual(before);
  if (action === "browser.signin.load") {
    const used = await db.query(
      "select last_used_at is not null as used from app.work_browser_signins where id=$1",
      [t.signinId],
    );
    expect(used.rows[0]?.used).toBe(false);
  }
  expect(replies.mock.calls.filter(([, f]) => "requestId" in f && f.requestId === id).length).toBe(0);
  expect(hasReply(t.d, id) || hasReply(replacement, id)).toBe(false);
}

describe("policy changes during a private sign-in", () => {
  replicas();

  it.each(["firstCommit", "announcement"] as const)(
    "checks browser permission after the credential lock wait at %s",
    async (phase) => {
      const action = "browser.signin.load";
      const t = await workingTurn();
      const pause = pauseRequest(action, phase);
      const replies = vi.spyOn(stack.peer.built.deviceHub, "replyOn");
      const requestId = t.send(action);
      try {
        await pause.ready();
        await db.query("begin");
        try {
          // Hold only this synthetic sign-in, independent of the device and policy rows.
          const lock = await db.query(
            "select last_used_at from app.work_browser_signins where id=$1 for update",
            [t.signinId],
          );
          expect(lock.rowCount).toBe(1);
          if (phase === "firstCommit") expect(lock.rows[0].last_used_at).toBeNull();
          pause.release();
          await eventually(async () => {
            const wait = await db.query(`select exists(select from pg_locks w
              where not w.granted and pg_backend_pid()=any(pg_blocking_pids(w.pid))
              and exists(select from pg_locks h where h.pid=w.pid
                and h.relation='app.work_browser_signins'::regclass)) as waiting`);
            return wait.rows[0].waiting;
          });
          const changed = await operator.request("PUT", "/api/v1/work-zone-policy", { allowBrowser: false });
          expect(changed.status).toBe(200);
        } finally {
          await db.query("rollback");
        }
      } finally {
        try {
          await pause.finish();
        } finally {
          expect(
            (await operator.request("PUT", "/api/v1/work-zone-policy", { allowBrowser: true })).status,
          ).toBe(200);
        }
      }
      const exposed = replies.mock.calls.some(
        ([, f]) => f.type === "browser.signin.state" && f.requestId === requestId && f.result.ok,
      );
      expect(exposed).toBe(false);
      expect(await t.read()).toMatchObject({ loaded: false, loads: phase === "firstCommit" ? 0 : 1 });
      const usage = await db.query(
        "select last_used_at is not null as used from app.work_browser_signins where id=$1",
        [t.signinId],
      );
      expect(usage.rows[0].used).toBe(phase !== "firstCommit");
    },
  );
});

describe("loss after the decision", () => {
  replicas();
  it.each(actions)(
    "retains one committed %s effect without replying after losing authority",
    async (action) => {
      const t = await workingTurn();
      const pause = pauseRequest(action, action === "browser.signin.load" ? "announcement" : "firstCommit");
      const replies = vi.spyOn(stack.peer.built.deviceHub, "replyOn");
      const id = t.send(action);
      let replacement: FakeDevice | undefined;
      try {
        await pause.ready();
        expect(await t.read()).toMatchObject(outcome(action));
        if (action === "browser.signin.load") {
          expect((await member.request("DELETE", `/api/v1/devices/${t.who.claims.deviceId}`)).status).toBe(
            200,
          );
        } else replacement = await replace(t.who);
      } finally {
        await pause.finish();
      }
      expect(replies.mock.calls.filter(([, f]) => "requestId" in f && f.requestId === id).length).toBe(0);
      expect(hasReply(t.d, id) || !!(replacement && hasReply(replacement, id))).toBe(false);
      const after = await t.read();
      if (action === "browser.signin.load") expect(after.loads).toBe(1);
      else expect(after).toMatchObject(outcome(action));
    },
  );
});
async function project() {
  const who = await pairSignedDevice(stack, operator);
  const d = await connect(who, true);
  const deviceId = who.claims.deviceId;
  expect((await operator.request("PATCH", `/api/v1/devices/${deviceId}`, { shared: true })).status).toBe(200);
  const name = `Spring ${randomUUID().slice(0, 8)}`;
  const res = await member.request("POST", "/api/v1/work-projects/creations", {
    name,
    parentId: team,
    deviceId,
    source: { kind: "empty" },
  });
  expect(res.status).toBe(202);
  const command = await d.command("project.create");
  expect(command.id).toBe(res.body!.id);
  const localId = `creation-${command.id}`;
  const read = async () =>
    (
      await db.query(
        `select state, unit_id, project_id,
   (select count(*)::int from app.projects where device_id=$2 and local_id=$3) as repos,
   (select count(*)::int from app.org_units where kind='project' and name=$4) as units,
   (select count(*)::int from app.audit_events where resource_id=$1::uuid::text) as audits
   from app.work_project_creations where id=$1::uuid`,
        [command.id, deviceId, localId, name],
      )
    ).rows[0];
  return {
    who,
    read,
    answer: () => d.answerProjectCreate(command.id, { localId, name }, `reliability/${command.payload.slug}`),
    fail: () => d.ack(command.id, false, "unavailable"),
  };
}

describe("project creation", () => {
  replicas();
  it("finalizes each current project command once including explicit failure", async () => {
    const a = await project();
    a.answer();
    await eventually(async () => (await a.read()).state === "done");
    expect(await a.read()).toMatchObject({ state: "done", units: 1, repos: 1 });
    const b = await project();
    b.fail();
    await eventually(async () => (await b.read()).state === "failed");
    expect(await b.read()).toMatchObject({ state: "failed", units: 0, repos: 0 });
  });

  it("refuses a stale project failure", () => staleProject("ack"));
});
describe("delayed project creation", () => {
  replicas();
  it.each(["dispatch", "firstCommit"] as const)("refuses a stale project result at %s", (phase) =>
    staleProject(phase),
  );
});
async function staleProject(phase: "dispatch" | "firstCommit" | "ack" | "secondCommit", rotate = false) {
  const t = await project();
  const before = await t.read();
  const handler = stack.peer.built.deviceHub.projectHandler!;
  const pause = gate(phase === "ack" ? "dispatch" : phase);
  try {
    if (phase === "ack") {
      const call = handler.onProjectCommandResult!.bind(handler);
      vi.spyOn(handler, "onProjectCommandResult").mockImplementationOnce((...args) =>
        pause.run(() => call(...args)),
      );
      t.fail();
    } else {
      const call = handler.onProjectCreateResult!.bind(handler);
      vi.spyOn(handler, "onProjectCreateResult").mockImplementationOnce((...args) =>
        pause.run(() => call(...args)),
      );
      t.answer();
    }
    await pause.ready();
    await replace(t.who, true, rotate);
  } finally {
    await pause.finish();
  }
  if (phase === "secondCommit") expect(await t.read()).toMatchObject({ state: "done", units: 1, repos: 1 });
  else expect(await t.read()).toEqual(before);
}

describe("missed rotation notice before effect", () => {
  replicas();
  it.each(actions)("fences %s at dispatch", (action) => stale(action, "dispatch", true));
  it("fences sign-in after its first read", () => stale("browser.signin.load", "firstCommit", true));
  it.each(["dispatch", "firstCommit", "secondCommit"] as const)(
    "serializes project result and rotation at %s",
    (phase) => staleProject(phase, true),
  );
});

describe("missed rotation notice after a committed effect", () => {
  replicas();
  it.each(actions)("does not route a delayed %s to either connection", async (action) => {
    const t = await workingTurn();
    const pause = pauseRequest(action, action === "browser.signin.load" ? "announcement" : "firstCommit");
    const replies = vi.spyOn(stack.peer.built.deviceHub, "replyOn");
    const id = t.send(action);
    let fresh: FakeDevice;
    try {
      await pause.ready();
      expect(await t.read()).toMatchObject(outcome(action));
      fresh = await replace(t.who, false, true);
    } finally {
      await pause.finish();
    }
    expect(replies.mock.calls.some(([, f]) => "requestId" in f && f.requestId === id)).toBe(false);
    expect(hasReply(t.d, id) || hasReply(fresh, id)).toBe(false);
    const after = await t.read();
    if (action === "browser.signin.load") expect(after.loads).toBe(1);
    else expect(after).toMatchObject(outcome(action));
  });
  it("preserves one committed project through replacement", () => staleProject("secondCommit"));
  it("checks the replacement after sign-in commit", async () => {
    const t = await workingTurn();
    const pause = pauseRequest("browser.signin.load", "announcement");
    const id = t.send("browser.signin.load");
    let fresh: FakeDevice;
    try {
      await pause.ready();
      expect(await t.read()).toMatchObject(outcome("browser.signin.load"));
      fresh = await replace(t.who);
    } finally {
      await pause.finish();
    }
    expect(hasReply(t.d, id) || hasReply(fresh, id)).toBe(false);
    expect((await t.read()).loads).toBe(1);
  });
});
