import { randomUUID } from "node:crypto";
import {
  type DeviceTerminalReport,
  encodeWorkTerminalOutput,
  WORK_TERMINAL_CLOSE,
  WORK_TERMINAL_LIMITS,
  type WorkTerminal,
  WorkTerminalList,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
  workTerminalPath,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { TEST_SETUP_TOKEN, TestClient, WEB_ORIGIN } from "../../testing";
import { eventually, FakeDevice, sleep } from "../../testing-device";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import {
  errorCode,
  invite,
  pairDevice,
  pairLegacyDevice,
  shareDevice,
  startSession,
} from "../../testing-workzone";

/**
 * ADR-0203 on real PostgreSQL and Redis, with two API instances: only the owner of a computer opens, sees or types in a
 * terminal there; both switches are needed, at the opening and afterwards; everybody else gets the answer for an unknown
 * id; and nothing typed or shown is stored or logged.
 */

const SECRET_IN = "typed-canary-7f3a";
const SECRET_OUT = "shown-canary-91bc";
const SIZE = { cols: 100, rows: 30 };
const ON: DeviceTerminalReport = { version: 1, optIn: true, available: true };

let stack: DeviceReplicas;
let su: pg.Client;
let logs = "";
let ada: TestClient;
let owen: TestClient;
let owenId: string;
/** Mia may use Owen's computer and reads his sessions there. */
let mia: TestClient;
let miaId: string;
/** The admin of another organization. */
let eve: TestClient;
let macToken: string;
let macId: string;
let mac: FakeDevice;
let projectId: string;
const sockets: Live[] = [];

interface Live {
  socket: WebSocket;
  states: Array<Record<string, unknown>>;
  output: Buffer[];
  closed: Promise<number>;
  send(frame: Record<string, unknown>): void;
}

async function live(who: TestClient, id: string, baseUrl = stack.baseUrl): Promise<Live | number> {
  const socket = new WebSocket(
    `${baseUrl.replace(/^http/, "ws")}${workTerminalPath(id)}`,
    [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${await who.token()}`],
    { headers: { origin: WEB_ORIGIN } },
  );
  const l: Live = {
    socket,
    states: [],
    output: [],
    closed: new Promise((resolve) => socket.on("close", (code) => resolve(code))),
    send: (frame) => socket.send(JSON.stringify(frame)),
  };
  socket.on("message", (data, binary) => {
    if (binary) l.output.push(Buffer.from(data as Buffer));
    else l.states.push(JSON.parse(String(data)) as Record<string, unknown>);
  });
  return new Promise((resolve) => {
    socket.once("open", () => {
      sockets.push(l);
      resolve(l);
    });
    socket.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      socket.terminate();
    });
    socket.once("error", () => {});
  });
}
const opened = async (...args: Parameters<typeof live>): Promise<Live> => {
  const l = await live(...args);
  if (typeof l === "number") throw new Error(`HTTP ${l}`);
  return l;
};

const list = async (who: TestClient) => {
  const res = await who.request("GET", "/api/v1/work-terminals");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return WorkTerminalList.parse(res.body);
};
const open = (who: TestClient, body: Record<string, unknown> = {}) =>
  who.request("POST", "/api/v1/work-terminals", { projectId, ...SIZE, ...body });
type Op = Record<string, unknown> & { op: string };
const nextOp = async (d: FakeDevice, op: string, match: (o: Op) => boolean = () => true, ms?: number) =>
  (await d.next((f) => f.type === "terminal" && (f.do as Op).op === op && match(f.do as Op), ms)).do as Op;
const report = (d: FakeDevice, terminalId: string, r: Record<string, unknown>) =>
  d.send({ type: "terminal.report", terminalId, report: r });
const policy = async (allowTerminals: boolean) => {
  const res = await ada.request("PUT", "/api/v1/work-zone-policy", { allowTerminals });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const deviceSwitch = (d: FakeDevice, terminals: Partial<DeviceTerminalReport>) =>
  d.send({ type: "capabilities", catalogs: [], fullAccessOptIn: false, terminals: { ...ON, ...terminals } });
const audits = async (action: string) =>
  (
    await su.query(
      "select actor_id, device_id, resource_id, metadata, result from app.audit_events where action = $1 order by occurred_at",
      [action],
    )
  ).rows as Array<{
    actor_id: string;
    resource_id: string | null;
    metadata: Record<string, unknown>;
    result: string;
  }>;

/** A running terminal of Owen's. */
async function running(body: Record<string, unknown> = {}): Promise<WorkTerminal> {
  const res = await open(owen, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const t = res.body as unknown as WorkTerminal;
  await nextOp(mac, "open", (o) => o.terminalId === t.id);
  report(mac, t.id, { state: "running", busy: false });
  await eventually(async () => (await list(owen)).terminals.find((x) => x.id === t.id)?.state === "running");
  return t;
}
const output = (terminalId: string, attachmentId: string, seq: number, text: string) =>
  encodeWorkTerminalOutput({
    kind: seq === 0 ? "reset" : "data",
    terminalId,
    attachmentId,
    seq,
    ...SIZE,
    payload: Buffer.from(text),
  })!;

async function connectMac(terminals: DeviceTerminalReport | undefined = ON): Promise<FakeDevice> {
  const d = await FakeDevice.connect(stack.baseUrl, macToken, undefined, {
    host: "desktop",
    ...(terminals ? { terminals } : {}),
  });
  d.send({
    type: "projects.sync",
    projects: [{ localId: "web", name: "web", gitRemote: null, defaultBranch: "main" }],
  });
  await d.next((f) => f.type === "projects.ack");
  return d;
}

beforeAll(async () => {
  stack = await startDeviceReplicas({
    env: { LOG_LEVEL: "debug" },
    logStream: {
      write(line: string) {
        logs += line;
      },
    },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ada = new TestClient(stack.baseUrl);
  const setup = await ada.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Ada Admin",
    email: "ada@example.test",
    password: "correct-horse-battery",
    orgName: "Autofy Labs",
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  ({ client: owen, userId: owenId } = await invite(stack, ada, "owen@example.test", "Owen", "developer"));
  ({ client: mia, userId: miaId } = await invite(stack, ada, "mia@example.test", "Mia", "lead"));
  let eveId: string;
  ({ client: eve, userId: eveId } = await invite(stack, ada, "eve@example.test", "Eve", "developer"));
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', $2)", [
    orgB,
    `evil-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [eveId]);
  await su.query("delete from app.org_members where user_id = $1", [eveId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    eveId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [orgB, eveId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, eveId]);

  const paired = await pairDevice(stack, owen, "Owen's Mac");
  macId = paired.deviceId;
  macToken = paired.token;
  mac = await connectMac();
  const projects = (await owen.request("GET", "/api/v1/projects")).body!.projects as Array<{
    id: string;
    name: string;
  }>;
  projectId = projects.find((p) => p.name === "web")!.id;
  await shareDevice(owen, macId, miaId);
}, 240_000);

afterAll(async () => {
  for (const l of sockets) l.socket.terminate();
  await mac?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

beforeEach(async () => {
  const redis = stack.built.core.bus.pub;
  const keys = await redis.keys("ocw:rl:*terminal:*");
  if (keys.length > 0) await redis.del(keys);
});

describe("off until both switches are on", () => {
  it("the organization's rule is off by default: nothing listed, an opening refused, the computer told no", async () => {
    expect(await list(owen)).toEqual({ terminals: [], devices: [] });
    const res = await open(owen);
    expect([res.status, errorCode(res)]).toEqual([403, "terminal_off_policy"]);
    expect(await nextOp(mac, "policy")).toEqual({ op: "policy", allowed: false });
    expect((await audits("work_terminal.refused")).at(-1)).toMatchObject({
      actor_id: owenId,
      result: "denied",
      metadata: { reason: "off_policy" },
    });
    // A page already open hears that the answer changed, without a terminal to speak of (ADR-0203).
    const told = async () =>
      (
        await su.query("select stream_id from app.stream_events where type = 'work_terminal.changed'")
      ).rows.map((r: { stream_id: string }) => r.stream_id);
    const before = await told();
    await policy(true);
    await nextOp(mac, "policy", (o) => o.allowed === true);
    await eventually(async () => (await told()).length === before.length + 1);
    expect((await told()).every((stream) => stream.includes(owenId))).toBe(true);
  });

  it("only an admin changes the organization's rule", async () => {
    for (const who of [owen, mia])
      expect((await who.request("PUT", "/api/v1/work-zone-policy", { allowTerminals: false })).status).toBe(
        403,
      );
  });

  it("the computer's own switch, its component and its connection each have a sentence", async () => {
    for (const [change, code] of [
      [{ optIn: false }, "off_device"],
      [{ available: false }, "unavailable"],
    ] as const) {
      deviceSwitch(mac, change);
      await eventually(async () => (await list(owen)).devices[0]?.refusal === code);
      const res = await open(owen);
      expect([res.status, errorCode(res)]).toEqual([409, `terminal_${code}`]);
      await nextOp(mac, "policy", (o) => o.allowed === false);
      deviceSwitch(mac, {});
      await eventually(async () => (await list(owen)).devices[0]?.refusal === null);
      await nextOp(mac, "policy", (o) => o.allowed === true);
    }
  });

  it("an older daemon, and one paired before signed identities, never hears of terminals", async () => {
    await mac.close();
    const old = await FakeDevice.connect(stack.baseUrl, macToken, undefined, { host: "desktop" });
    await eventually(async () => (await list(owen)).devices[0]?.refusal === "unsupported");
    expect(errorCode(await open(owen))).toBe("terminal_unsupported");
    expect(old.frames.filter((f) => f.type === "terminal")).toEqual([]);
    await old.close();

    const legacy = await pairLegacyDevice(stack, owen, "Old Mac");
    const jwt = await FakeDevice.exchange(stack.baseUrl, legacy.token).catch(() => null);
    if (jwt) {
      const link = await FakeDevice.open(stack.baseUrl, jwt);
      link.send({
        type: "hello",
        protocolVersion: 1,
        device: { name: "Old Mac", platform: "darwin", daemonVersion: "0.6.8", host: "desktop" },
        runtimes: [],
        terminals: ON,
      });
      await link.next((f) => f.type === "welcome");
      expect((await list(owen)).devices.find((d) => d.deviceId === legacy.deviceId)?.refusal).toBe(
        "unsupported",
      );
      await link.close();
    }
    await su.query("update app.devices set revoked_at = now() where id = $1", [legacy.deviceId]);
    mac = await connectMac();
    await eventually(async () => (await list(owen)).devices[0]?.refusal === null);
  });
});

describe("the owner's terminal", () => {
  it("opens in the project, runs, is named, renamed, restarted and closed", async () => {
    const res = await open(owen);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const t = res.body as unknown as WorkTerminal;
    expect(t).toMatchObject({
      projectId,
      sessionId: null,
      state: "starting",
      name: "Terminal",
      deviceId: macId,
    });
    expect(await nextOp(mac, "open")).toEqual({
      op: "open",
      terminalId: t.id,
      projectLocalId: "web",
      sessionId: null,
      ...SIZE,
    });
    report(mac, t.id, { state: "running", busy: true });
    await eventually(async () => (await list(owen)).terminals[0]?.busy === true);
    expect((await running()).name).toBe("Terminal 2");

    expect((await owen.request("POST", `/api/v1/work-terminals/${t.id}/restart`, SIZE)).status).toBe(409);
    report(mac, t.id, { state: "exited", exitCode: 3 });
    await eventually(async () => (await list(owen)).terminals[0]?.exitCode === 3);
    expect(
      (await owen.request("PATCH", `/api/v1/work-terminals/${t.id}`, { name: " Server " })).body,
    ).toMatchObject({
      name: "Server",
      state: "exited",
    });
    expect(
      (await owen.request("PATCH", `/api/v1/work-terminals/${t.id}`, { name: "a\u001b[2J" })).status,
    ).toBe(400);
    expect((await owen.request("POST", `/api/v1/work-terminals/${t.id}/restart`, SIZE)).body).toMatchObject({
      state: "starting",
      exitCode: null,
    });
    await nextOp(mac, "restart", (o) => o.terminalId === t.id);

    for (const x of (await list(owen)).terminals) {
      expect((await owen.request("DELETE", `/api/v1/work-terminals/${x.id}`)).status).toBe(204);
      await nextOp(mac, "close", (o) => o.terminalId === x.id);
    }
    expect((await list(owen)).terminals).toEqual([]);
    expect((await audits("work_terminal.closed")).at(-1)?.metadata.reason).toBe("closed");
    const audit = JSON.stringify([
      ...(await audits("work_terminal.opened")),
      ...(await audits("work_terminal.closed")),
    ]);
    expect(audit).not.toMatch(/Server|"name"|web|\//);
  });

  it("opens in a session's folder, and never takes the session's checkout", async () => {
    const sessionId = await startSession(owen, mac, projectId);
    const before = await su.query("select status, updated_at from app.work_sessions where id = $1", [
      sessionId,
    ]);
    const res = await open(owen, { sessionId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await nextOp(mac, "open")).toMatchObject({ sessionId, projectLocalId: "web" });
    expect(
      (await su.query("select status, updated_at from app.work_sessions where id = $1", [sessionId])).rows,
    ).toEqual(before.rows);
    expect((await open(owen, { sessionId: randomUUID() })).status).toBe(404);
    await owen.request("DELETE", `/api/v1/work-terminals/${(res.body as { id: string }).id}`);
  });

  it("holds the limit per computer", async () => {
    const ids: string[] = [];
    for (let i = 0; i < WORK_TERMINAL_LIMITS.perDevice; i++) {
      const [row] = (
        await su.query(
          `insert into app.work_terminals (organization_id, user_id, device_id, project_id, name, state)
           select organization_id, owner_user_id, id, $2, 'x', 'running' from app.devices where id = $1 returning id`,
          [macId, projectId],
        )
      ).rows as Array<{ id: string }>;
      ids.push(row!.id);
    }
    expect(errorCode(await open(owen))).toBe("terminal_limit");
    await su.query("delete from app.work_terminals where id = any($1)", [ids]);
  });

  it("an opening the computer never answered is dropped", async () => {
    const t = (await open(owen)).body as unknown as WorkTerminal;
    await su.query("update app.work_terminals set started_at = now() - interval '1 minute' where id = $1", [
      t.id,
    ]);
    expect((await list(owen)).terminals).toEqual([]);
  });
});

describe("nobody else", () => {
  it("a teammate who may use the computer, an admin and another organization get the answer for an unknown id", async () => {
    const t = await running();
    const sessionId = await startSession(owen, mac, projectId);
    mac.frames.length = 0;
    const refusedBefore = (await audits("work_terminal.refused")).length;
    const unknown = randomUUID();
    for (const who of [mia, ada, eve]) {
      expect((await list(who)).terminals).toEqual([]);
      expect((await list(who)).devices).toEqual([]);
      const base = "/api/v1/work-terminals";
      for (const call of [
        (id: string) => who.request("PATCH", `${base}/${id}`, { name: "Mine" }),
        (id: string) => who.request("POST", `${base}/${id}/restart`, SIZE),
        (id: string) => who.request("DELETE", `${base}/${id}`),
      ]) {
        const [real, fake] = [await call(t.id), await call(unknown)];
        expect([real.status, errorCode(real)]).toEqual([404, errorCode(fake)]);
      }
      expect(await live(who, t.id)).toBe(404);
      const [real, fake] = [await open(who), await open(who, { projectId: unknown })];
      expect([real.status, real.body]).toEqual([404, fake.body]);
      expect((await open(who, { sessionId })).status).toBe(404);
    }
    // Written down for the organization that owns the computer, with the person who tried.
    const refused = (await audits("work_terminal.refused")).slice(refusedBefore);
    expect(new Set(refused.map((r) => r.metadata.reason))).toEqual(new Set(["not_owner"]));
    expect(refused.some((r) => r.actor_id === miaId)).toBe(true);
    // Nothing reached the computer.
    await sleep(200);
    expect(mac.frames.filter((f) => f.type === "terminal" && (f.do as Op).op !== "policy")).toEqual([]);
    expect((await list(owen)).terminals.map((x) => x.name)).toEqual([t.name]);

    // Not in anybody's realtime either: the events live on the owner's own topic, and carry an id.
    const events = (
      await su.query("select stream_id, payload from app.stream_events where type = 'work_terminal.changed'")
    ).rows as Array<{ stream_id: string; payload: Record<string, unknown> }>;
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.stream_id).toBe(`user:${owenId}`);
      expect(Object.keys(e.payload)).toEqual(["terminalId"]);
    }
    await owen.request("DELETE", `/api/v1/work-terminals/${t.id}`);
  });

  it("the row itself is hidden from an admin's transaction and from one with no user", async () => {
    const t = await running();
    const { core } = stack.built;
    const { sql } = await import("drizzle-orm");
    const org = (await su.query("select organization_id from app.devices where id = $1", [macId]))
      .rows[0] as {
      organization_id: string;
    };
    for (const userId of [miaId, null]) {
      const rows = await core.db.withTenant({ organizationId: org.organization_id, userId }, (tx) =>
        tx.execute(sql`select id from app.work_terminals`),
      );
      expect(rows.rows).toEqual([]);
    }
    await owen.request("DELETE", `/api/v1/work-terminals/${t.id}`);
  });

  it("an agent's or a computer's own credential opens nothing: this is for people", async () => {
    const jwt = await FakeDevice.exchange(stack.baseUrl, macToken);
    for (const token of [jwt, "ocw_agent_not-a-person"])
      for (const method of ["GET", "POST"]) {
        const res = await fetch(`${stack.baseUrl}/api/v1/work-terminals`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(method === "POST" ? { body: JSON.stringify({ projectId, ...SIZE }) } : {}),
        });
        expect(res.status).toBe(401);
      }
  });

  it("signed out: 401", async () => {
    const nobody = new TestClient(stack.baseUrl);
    expect((await nobody.request("GET", "/api/v1/work-terminals")).status).toBe(401);
    expect((await open(nobody)).status).toBe(401);
  });

  it("a server other people use has none, and one that starts to be shared loses the ones it had", async () => {
    const paired = await pairDevice(stack, owen, "Server");
    const server = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
      host: "service",
      terminals: ON,
    });
    server.send({
      type: "projects.sync",
      projects: [{ localId: "srv", name: "srv", gitRemote: null, defaultBranch: "main" }],
    });
    await server.next((f) => f.type === "projects.ack");
    const project = (
      (await owen.request("GET", "/api/v1/projects")).body!.projects as Array<{ id: string; name: string }>
    ).find((p) => p.name === "srv")!.id;
    const own = await open(owen, { projectId: project });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const id = (own.body as { id: string }).id;
    report(server, id, { state: "running", busy: false });
    const l = await opened(owen, id);
    l.send({ type: "resize", ...SIZE });
    await nextOp(server, "attach");

    await shareDevice(owen, paired.deviceId, miaId);
    expect(await nextOp(server, "policy", (o) => o.allowed === false)).toBeTruthy();
    expect([WORK_TERMINAL_CLOSE.done, WORK_TERMINAL_CLOSE.noPermission]).toContain(await l.closed);
    expect(errorCode(await open(owen, { projectId: project }))).toBe("terminal_shared_server");
    expect((await open(mia, { projectId: project })).status).toBe(404);
    expect((await list(owen)).terminals).toEqual([]);
    expect((await audits("work_terminal.closed")).at(-1)?.metadata.reason).toBe("access_lost");
    await server.close();
  });
});

describe("the live socket", () => {
  beforeEach(() => {
    mac.frames.length = 0;
  });

  it.each(["same", "peer"])("types, draws and comes back with the screen (%s instance)", async (where) => {
    const t = await running();
    const baseUrl = where === "peer" ? stack.peer.baseUrl : stack.baseUrl;
    const l = await opened(owen, t.id, baseUrl);
    l.send({ type: "resize", ...SIZE });
    const attach = await nextOp(mac, "attach");
    expect(attach).toMatchObject({ terminalId: t.id, ...SIZE });
    const attachmentId = attach.attachmentId as string;
    expect(l.states[0]).toEqual({
      type: "state",
      state: "running",
      exitCode: null,
      busy: false,
      online: true,
    });

    await mac.sendBinary(output(t.id, attachmentId, 0, "$ "));
    await mac.sendBinary(output(t.id, attachmentId, 1, SECRET_OUT));
    await eventually(async () => l.output.length === 2);
    expect(l.output[1]!.subarray(42).toString()).toBe(SECRET_OUT);

    for (const c of SECRET_IN) l.send({ type: "input", data: c });
    let typed = "";
    while (typed.length < SECRET_IN.length) typed += (await nextOp(mac, "input")).data as string;
    expect(typed).toBe(SECRET_IN);
    l.send({ type: "ack", bytes: 19 });
    expect(await nextOp(mac, "ack")).toEqual({ op: "ack", terminalId: t.id, attachmentId, bytes: 19 });

    // A lost frame: the window asks for the screen again instead of drawing past the gap.
    await mac.sendBinary(output(t.id, attachmentId, 5, "late"));
    await nextOp(mac, "detach");
    await nextOp(mac, "attach");
    await sleep(100);
    expect(l.output).toHaveLength(2);
    await mac.sendBinary(output(t.id, attachmentId, 0, "again"));
    await eventually(async () => l.output.length === 3);

    l.socket.close();
    await nextOp(mac, "detach", (o) => o.attachmentId === attachmentId);
    await owen.request("DELETE", `/api/v1/work-terminals/${t.id}`);
  });

  it("takes output only from the computer that holds the terminal", async () => {
    const t = await running();
    const l = await opened(owen, t.id);
    l.send({ type: "resize", ...SIZE });
    const attachmentId = (await nextOp(mac, "attach")).attachmentId as string;
    const paired = await pairDevice(stack, mia, "Mia's Mac");
    const other = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
      host: "desktop",
      terminals: ON,
    });
    await other.sendBinary(output(t.id, attachmentId, 0, "forged"));
    report(other, t.id, { state: "ended", reason: "closed" });
    await sleep(300);
    expect(l.output).toEqual([]);
    expect((await list(owen)).terminals).toHaveLength(1);
    await other.close();
    l.socket.close();
    await owen.request("DELETE", `/api/v1/work-terminals/${t.id}`);
  });

  it("the link breaks and returns: the same terminal, attached again; what the computer lost is forgotten", async () => {
    const kept = await running();
    const lost = await running();
    const l = await opened(owen, kept.id);
    l.send({ type: "resize", ...SIZE });
    await nextOp(mac, "attach");
    await mac.close();
    await eventually(async () => l.states.at(-1)?.online === false, 40_000).catch(() => {});
    mac = await connectMac({ ...ON, open: [{ id: kept.id, state: "running", exitCode: null, busy: true }] });
    await nextOp(mac, "attach", (o) => o.terminalId === kept.id);
    expect((await list(owen)).terminals.map((t) => t.id)).toEqual([kept.id]);
    expect((await audits("work_terminal.closed")).at(-1)).toMatchObject({
      resource_id: lost.id,
      metadata: { reason: "device_restarted" },
    });
    l.socket.close();
    await owen.request("DELETE", `/api/v1/work-terminals/${kept.id}`);
  }, 60_000);

  it("a terminal closed while the computer was away is closed there when it returns", async () => {
    const t = await running();
    await mac.close();
    expect((await owen.request("DELETE", `/api/v1/work-terminals/${t.id}`)).status).toBe(204);
    mac = await connectMac({ ...ON, open: [{ id: t.id, state: "running", exitCode: null, busy: false }] });
    await nextOp(mac, "close", (o) => o.terminalId === t.id);
  });

  it("one window too many closes the oldest, for good", async () => {
    const t = await running();
    const all: Live[] = [];
    for (let i = 0; i <= WORK_TERMINAL_LIMITS.viewers; i++) all.push(await opened(owen, t.id));
    expect(await all[0]!.closed).toBe(WORK_TERMINAL_CLOSE.done);
    await eventually(async () => all.at(-1)!.states.length > 0);
    await owen.request("DELETE", `/api/v1/work-terminals/${t.id}`);
  });
});

describe("taken away", () => {
  const workZone = async (enabled: boolean) => {
    const res = await ada.request("PUT", "/api/v1/module-access", {
      subject: { kind: "user", userId: owenId },
      scopeUnitId: null,
      module: "work_zone",
      enabled,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const cases: Array<[string, string, () => Promise<unknown> | unknown, () => Promise<unknown> | unknown]> = [
    ["the organization's rule goes off", "off_policy", () => policy(false), () => policy(true)],
    [
      "the computer's switch goes off",
      "off_device",
      () => deviceSwitch(mac, { optIn: false }),
      () => deviceSwitch(mac, {}),
    ],
    ["the person loses the Work Zone", "access_lost", () => workZone(false), () => workZone(true)],
  ];
  it.each(cases)(
    "when %s, the terminal ends on the computer and in every window",
    async (_t, reason, off, on) => {
      const t = await running();
      const here = await opened(owen, t.id);
      const there = await opened(owen, t.id, stack.peer.baseUrl);
      await eventually(async () => here.states.length > 0 && there.states.length > 0);
      mac.frames.length = 0;
      await off();
      await nextOp(mac, "policy", (o) => o.allowed === false);
      expect([1000, 4403]).toContain(await here.closed);
      expect([1000, 4403]).toContain(await there.closed);
      expect((await audits("work_terminal.closed")).at(-1)).toMatchObject({
        resource_id: t.id,
        metadata: { reason },
      });
      await on();
      await eventually(async () => (await list(owen)).devices[0]?.refusal === null);
    },
  );

  it("when the person is deactivated, their windows close and the computer is told", async () => {
    const { client: sam, userId: samId } = await invite(stack, ada, "sam@example.test", "Sam", "developer");
    const paired = await pairDevice(stack, sam, "Sam's Mac");
    const d = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
      host: "desktop",
      terminals: ON,
    });
    d.send({
      type: "projects.sync",
      projects: [{ localId: "sam", name: "sam", gitRemote: null, defaultBranch: "main" }],
    });
    await d.next((f) => f.type === "projects.ack");
    const project = (
      (await sam.request("GET", "/api/v1/projects")).body!.projects as Array<{ id: string; name: string }>
    ).find((p) => p.name === "sam")!.id;
    const id = ((await open(sam, { projectId: project })).body as { id: string }).id;
    report(d, id, { state: "running", busy: false });
    const l = await opened(sam, id);
    const res = await ada.request("POST", `/api/v1/members/${samId}/deactivate`, {});
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect([1000, 4401, 4403]).toContain(await l.closed);
    // Their computer loses its link, or is told no: either way it closes everything.
    await eventually(
      async () => d.closed || d.frames.some((f) => f.type === "terminal" && (f.do as Op).allowed === false),
    );
    await d.close().catch(() => {});
  });

  it("when the computer is revoked, its terminals are gone", async () => {
    const paired = await pairDevice(stack, owen, "Second Mac");
    const d = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
      host: "desktop",
      terminals: ON,
    });
    d.send({
      type: "projects.sync",
      projects: [{ localId: "two", name: "two", gitRemote: null, defaultBranch: "main" }],
    });
    await d.next((f) => f.type === "projects.ack");
    const project = (
      (await owen.request("GET", "/api/v1/projects")).body!.projects as Array<{ id: string; name: string }>
    ).find((p) => p.name === "two")!.id;
    const id = ((await open(owen, { projectId: project })).body as { id: string }).id;
    report(d, id, { state: "running", busy: false });
    const l = await opened(owen, id);
    expect((await owen.request("DELETE", `/api/v1/devices/${paired.deviceId}`)).status).toBeLessThan(300);
    expect(await l.closed).toBe(WORK_TERMINAL_CLOSE.done);
    expect((await open(owen, { projectId: project })).status).toBe(404);
    expect((await list(owen)).terminals.map((t) => t.id)).not.toContain(id);
    expect(await live(owen, id)).toBe(404);
    await d.close().catch(() => {});
  });
});

it("nothing typed or shown is stored or logged", async () => {
  const columns = (
    await su.query(
      `select table_schema s, table_name t, column_name c from information_schema.columns
       where table_schema = 'app' and data_type in ('text', 'jsonb', 'character varying')`,
    )
  ).rows as Array<{ s: string; t: string; c: string }>;
  for (const { s, t, c } of columns) {
    const hit = await su.query(`select 1 from "${s}"."${t}" where "${c}"::text ~ $1 limit 1`, [
      `${SECRET_IN}|${SECRET_OUT}`,
    ]);
    expect(hit.rowCount, `${s}.${t}.${c}`).toBe(0);
  }
  expect(logs.length).toBeGreaterThan(0);
  expect(logs).not.toContain(SECRET_IN);
  expect(logs).not.toContain(SECRET_OUT);
}, 60_000);
