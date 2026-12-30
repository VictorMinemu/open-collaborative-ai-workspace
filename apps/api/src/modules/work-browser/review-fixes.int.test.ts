import { randomUUID } from "node:crypto";
import { encodeWorkBrowserFrame } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, sleep } from "../../testing-device";
import {
  grantWorkHost,
  invite,
  pairDevice,
  setAudience,
  shareDevice,
  startSession,
} from "../../testing-workzone";
import { createPermissionService } from "../organization";
import { takeWorkLease } from "./lease";
import {
  fakeJpeg,
  type Json,
  lastState,
  type WorkLiveSocket,
  waitFor,
  waitState,
  workLiveSocket,
} from "./live-testing";
import { sealWorkSignIn } from "./signins";

/**
 * The fixes of the Phase 07.13 code review (07.13-REVIEW.md, API side) on a real PostgreSQL + Redis and the full API:
 * who may take a page that holds a member's sign-in and who receives its frames (HI-03). The fake daemon speaks the
 * Device Link.
 */

const ADMIN = { name: "Ada Admin", email: "ada@example.test", password: "correct-horse-battery" };
const ORIGIN = "http://localhost:3000";

let stack: TestStack;
let su: pg.Client;
let orgId: string;
let ada: TestClient;
let owen: TestClient;
let owenId: string;
/** Mia and Pia may use Owen's device: they ask the turns of these tests. */
let mia: TestClient;
let miaId: string;
let pia: TestClient;
let piaId: string;
let dId: string;
let dToken: string;
let d: FakeDevice;
let projectId: string;
const sockets: WorkLiveSocket[] = [];

const core = () => stack.built.core;
const hub = () => {
  const h = stack.built.workBrowser.live();
  if (!h) throw new Error("live view not registered");
  return h;
};

async function open(who: TestClient, sessionId: string): Promise<WorkLiveSocket> {
  const s = await workLiveSocket(stack.baseUrl, await who.token(), sessionId);
  sockets.push(s);
  return s;
}

const send = (s: WorkLiveSocket, frame: Json) => s.socket.send(JSON.stringify(frame));

/** `as` asks a turn of `sid`: the device received the prompt and runs it (in flight). Returns the prompt id. */
async function ask(as: TestClient, sid: string): Promise<string> {
  const res = await as.request("POST", `/api/v1/work-sessions/${sid}/prompts`, { body: "Check the app" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const promptId = res.body!.id as string;
  const cmd = await d.command("prompt", sid);
  d.ack(cmd.id);
  d.event(sid, { type: "prompt.started", promptId });
  await eventually(async () => {
    const r = await su.query("select status from app.work_prompts where id = $1", [promptId]);
    return ["dispatched", "running"].includes((r.rows[0] as Json | undefined)?.status as string) || undefined;
  });
  return promptId;
}

/** A fresh session of `creator` on Owen's device whose turn `asker` asked, with an open page on ORIGIN. */
async function askedSessionWithPage(
  asker: TestClient = mia,
  creator: TestClient = owen,
): Promise<{ sid: string; promptId: string }> {
  const sid = await startSession(creator, d, projectId);
  const promptId = await ask(asker, sid);
  d.browserEvent(sid, { kind: "opened", origin: ORIGIN, promptId });
  await eventually(async () => (await browserRow(sid))?.state === "open" || undefined);
  return { sid, promptId };
}

const browserRow = async (sessionId: string) =>
  (await su.query("select * from app.work_browsers where work_session_id = $1", [sessionId])).rows[0] as
    | Json
    | undefined;

/** The next `browser.*` frame of `type` for the session the device received. */
const deviceFrame = (type: string, sessionId: string, more: (f: Json) => boolean = () => true) =>
  d.next((f) => f.type === type && f.sessionId === sessionId && more(f as Json)) as Promise<Json>;

function frame(sessionId: string, jpeg: Uint8Array): Uint8Array {
  const bytes = encodeWorkBrowserFrame({ sessionId, width: 960, height: 600, jpeg });
  if (!bytes) throw new Error("frame did not encode");
  return bytes;
}

const tags = (s: WorkLiveSocket) => s.binary.map((b) => b[3]);

/** Sends frames from Owen's device until `until()` holds. */
async function pump(sessionId: string, tag: number, until: () => boolean, timeoutMs = 6000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!until()) {
    if (Date.now() > end) throw new Error("frames never arrived");
    await d.sendBinary(frame(sessionId, fakeJpeg(tag)));
    await sleep(100);
  }
}

/** `s` takes the lease of `sid` and is controlling; returns the lease id the device was told. */
async function take(s: WorkLiveSocket, sid: string): Promise<string> {
  send(s, { type: "take" });
  const held = await deviceFrame("browser.lease", sid, (f) => f.state === "held");
  await waitFor(() => s.json.some((f) => f.type === "lease"));
  await waitState(s, "controlling", 4000);
  return held.leaseId as string;
}

const refusals = (s: WorkLiveSocket) => s.json.filter((f) => f.type === "refused");
const setSignedIn = (sid: string, userId: string | null) =>
  su.query("update app.work_browsers set signin_user_id = $2 where work_session_id = $1", [sid, userId]);

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ada = new TestClient(stack.baseUrl);
  const setup = await ada.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  orgId = (setup.body!.organization as Json).id as string;
  ({ client: owen, userId: owenId } = await invite(stack, ada, "owen@example.test", "Owen", "developer"));
  ({ client: mia, userId: miaId } = await invite(stack, ada, "mia@example.test", "Mia Lopez", "developer"));
  ({ client: pia, userId: piaId } = await invite(stack, ada, "pia@example.test", "Pia", "developer"));
  expect((await ada.request("PUT", "/api/v1/work-zone-policy", { allowBrowser: true })).status).toBe(200);

  const paired = await pairDevice(stack, owen, "Owen's Mac");
  dId = paired.deviceId;
  dToken = paired.token;
  d = await FakeDevice.connect(stack.baseUrl, dToken, undefined, { browser: { version: 1, optIn: true } });
  d.send({
    type: "projects.sync",
    projects: [{ localId: "web", name: "web", gitRemote: null, defaultBranch: "main" }],
  });
  await d.next((f) => f.type === "projects.ack");
  const projects = (await owen.request("GET", "/api/v1/projects")).body!.projects as Array<{
    id: string;
    name: string;
  }>;
  projectId = projects.find((p) => p.name === "web")!.id;
  await shareDevice(owen, dId, miaId);
  await shareDevice(owen, dId, piaId);
  await grantWorkHost(stack, owen, { deviceId: dId, projectId, runtime: "claude-code", maxMode: "default" });
}, 240_000);

afterAll(async () => {
  for (const s of sockets) s.socket.terminate();
  await d?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("HI-03: a page with another member's sign-in loaded is never taken, and its frames reach only that member", () => {
  it("the asker may not take a page that holds someone else's sign-in: viewerCan control false, take refused", async () => {
    const { sid } = await askedSessionWithPage(mia);
    await setSignedIn(sid, owenId);
    const miaLive = await open(mia, sid);
    expect(await waitState(miaLive, "private")).toMatchObject({ privateReason: "member_session" });
    expect(miaLive.json.find((f) => f.type === "viewerCan")).toEqual({
      type: "viewerCan",
      watch: true,
      control: false,
    });
    send(miaLive, { type: "take" });
    await waitFor(() => refusals(miaLive).length >= 1);
    expect(refusals(miaLive)).toEqual([{ type: "refused", op: "take", reason: "not_allowed" }]);
    expect((await browserRow(sid))?.lease_id).toBeNull();
    expect(d.frames.some((f) => f.type === "browser.lease" && f.sessionId === sid)).toBe(false);

    // The conditional take itself refuses too (defence in depth behind the live view's decision).
    const perms = createPermissionService(core());
    const taken = await core().db.withTenant({ organizationId: orgId, userId: miaId }, (tx) =>
      takeWorkLease(tx, core(), perms, { sessionId: sid, userId: miaId }),
    );
    expect(taken).toEqual({ refused: "not_allowed" });
    expect((await browserRow(sid))?.lease_id).toBeNull();

    // Her own sign-in on the page leaves her the asker's right.
    await setSignedIn(sid, miaId);
    await waitState(miaLive, "live", 3000);
    const again = await open(mia, sid);
    await waitFor(() => again.json.find((f) => f.type === "viewerCan"));
    expect(again.json.find((f) => f.type === "viewerCan")).toMatchObject({ control: true });
    await take(again, sid);
    send(again, { type: "release", save: false });
    await deviceFrame("browser.lease", sid, (f) => f.state === "released");
    miaLive.close();
    again.close();
  });

  it("the device is told who holds the lease (`held { holderUserId }`), so it can check the loaded sign-in itself", async () => {
    const { sid } = await askedSessionWithPage(mia);
    const miaLive = await open(mia, sid);
    await waitState(miaLive, "live");
    send(miaLive, { type: "take" });
    const held = await deviceFrame("browser.lease", sid, (f) => f.state === "held");
    expect(held).toEqual({
      type: "browser.lease",
      sessionId: sid,
      leaseId: expect.any(String),
      state: "held",
      holderUserId: miaId,
    });
    await waitState(miaLive, "controlling", 4000);
    send(miaLive, { type: "release", save: false });
    expect(await deviceFrame("browser.lease", sid, (f) => f.state === "released")).not.toHaveProperty(
      "holderUserId",
    );
    miaLive.close();
  });

  it("a lease holder gets no frame once another member's sign-in is on the page: the sign-in gate comes first", async () => {
    const { sid } = await askedSessionWithPage(mia);
    const miaLive = await open(mia, sid);
    await waitState(miaLive, "live");
    await take(miaLive, sid);
    await pump(sid, 51, () => tags(miaLive).includes(51));

    await setSignedIn(sid, owenId);
    expect(await waitState(miaLive, "private", 3000)).toMatchObject({
      privateReason: "member_session",
      memberName: "Owen",
      host: null,
    });
    const seen = miaLive.binary.length;
    for (let i = 0; i < 5; i++) {
      await d.sendBinary(frame(sid, fakeJpeg(52)));
      await sleep(60);
    }
    await sleep(300);
    expect(miaLive.binary.slice(seen).map((b) => b[3])).not.toContain(52);
    expect(lastState(miaLive)?.state).toBe("private");
    miaLive.close();
  });
});

/** Whether the server lets binary frames pass to `userId`'s viewers of `sid` now (the gate's pushed answer). */
const framesFor = (sid: string, userId: string) =>
  hub()
    .stats()
    .sessions.find((s) => s.sessionId === sid)
    ?.viewers.filter((v) => v.userId === userId)
    .map((v) => v.frames);

/** Seals `userId`'s Work Zone sign-in for ORIGIN through the module's own seal (as that member). */
async function sealFor(userId: string, sid: string): Promise<string> {
  const sealed = await core().db.withTenant({ organizationId: orgId, userId }, (tx) =>
    sealWorkSignIn(tx, core(), {
      userId,
      origin: ORIGIN,
      rawState: JSON.stringify({
        cookies: [
          {
            name: "sid",
            value: `v-${randomUUID()}`,
            domain: "localhost",
            path: "/",
            expires: 2_000_000_000,
            httpOnly: true,
            secure: false,
            sameSite: "Lax",
          },
        ],
        origins: [],
      }),
      device: { deviceId: dId, sessionId: sid },
    }),
  );
  if (!sealed) throw new Error("nothing sealed");
  return sealed.signinId;
}

/** Mia's personal session on Owen's device (seen by her and the device owner), her turn in flight, a page open. */
async function miasSignInSession(): Promise<{ sid: string; promptId: string }> {
  const sid = await startSession(mia, d, projectId);
  await setAudience(mia, sid, { kind: "owner" });
  const promptId = await ask(mia, sid);
  d.browserEvent(sid, { kind: "opened", origin: ORIGIN, promptId });
  await eventually(async () => (await browserRow(sid))?.state === "open" || undefined);
  return { sid, promptId };
}

/** The device asks for the turn asker's sign-in of ORIGIN; resolves with the answer's result. */
async function load(sid: string, promptId: string, onReply?: () => void): Promise<Json> {
  const requestId = randomUUID();
  let seen = false;
  const listener = (data: unknown, isBinary: boolean) => {
    if (isBinary || seen) return;
    const f = JSON.parse(String(data)) as Json;
    if (f.type === "browser.signin.state" && f.requestId === requestId) {
      seen = true;
      onReply?.();
    }
  };
  d.ws.on("message", listener);
  try {
    d.send({ type: "browser.signin.load", requestId, sessionId: sid, promptId, origin: ORIGIN });
    const reply = await d.next((f) => f.type === "browser.signin.state" && f.requestId === requestId);
    return reply.result as Json;
  } finally {
    d.ws.off("message", listener);
  }
}

describe("MD-02: the gate closes at once on a new lease or a new sign-in, not one refresh later", () => {
  it("when the holder learns it holds the lease, every other viewer here already gets no frame", async () => {
    const { sid } = await askedSessionWithPage(mia);
    const owenLive = await open(owen, sid);
    const miaLive = await open(mia, sid);
    await waitState(owenLive, "live");
    await waitState(miaLive, "live");
    let atLease: boolean[] | undefined;
    miaLive.socket.on("message", (data, isBinary) => {
      if (isBinary || atLease) return;
      if ((JSON.parse(String(data)) as Json).type === "lease") atLease = framesFor(sid, owenId);
    });
    await take(miaLive, sid);
    expect(atLease).toEqual([false]);
    send(miaLive, { type: "release", save: false });
    await deviceFrame("browser.lease", sid, (f) => f.state === "released");
    owenLive.close();
    miaLive.close();
  });

  it("when the device gets the member's state, every other viewer here already gets no frame", async () => {
    const { sid, promptId } = await miasSignInSession();
    await sealFor(miaId, sid);
    const owenLive = await open(owen, sid);
    await waitState(owenLive, "live");
    let atReply: boolean[] | undefined;
    const result = await load(sid, promptId, () => {
      atReply = framesFor(sid, owenId);
    });
    expect(result.ok).toBe(true);
    expect(atReply).toEqual([false]);
    expect(await waitState(owenLive, "private", 3000)).toMatchObject({ privateReason: "member_session" });
    owenLive.close();
  });
});

describe("LO-01: pointer-only input keeps the lease's row fresh", () => {
  it("a holder who only moves the pointer for longer than the keep interval has the row's expiry pushed", async () => {
    const { sid } = await askedSessionWithPage(mia);
    const miaLive = await open(mia, sid);
    await waitState(miaLive, "live");
    await take(miaLive, sid);
    const before = Date.parse(String((await browserRow(sid))?.lease_expires_at));
    // 31 s later on the API's clock (past the 30 s keep interval), only pointer moves and a scroll.
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 31_000);
    try {
      send(miaLive, { type: "mouse", event: "move", x: 5, y: 5, button: "none" });
      send(miaLive, { type: "wheel", x: 5, y: 5, dx: 0, dy: 40 });
      await eventually(
        async () =>
          Date.parse(String((await browserRow(sid))?.lease_expires_at)) >= before + 25_000 || undefined,
        // The live view's sweep renews the row, and it runs every 15 s.
        20_000,
      );
    } finally {
      spy.mockRestore();
    }
    const row = await browserRow(sid);
    // Nothing that may leave something in the page was sent: the lease is still input-free.
    expect(row).toMatchObject({ controller_user_id: miaId, lease_input: false });
    send(miaLive, { type: "release", save: false });
    await deviceFrame("browser.lease", sid, (f) => f.state === "released");
    miaLive.close();
  });
});

/** `who`'s personal session on Owen's device with their own sign-in loaded in their in-flight turn. */
async function signedInSession(who: TestClient, userId: string): Promise<string> {
  const sid = await startSession(who, d, projectId);
  await setAudience(who, sid, { kind: "owner" });
  const promptId = await ask(who, sid);
  d.browserEvent(sid, { kind: "opened", origin: ORIGIN, promptId });
  await eventually(async () => (await browserRow(sid))?.state === "open" || undefined);
  await sealFor(userId, sid);
  expect((await load(sid, promptId)).ok).toBe(true);
  expect(await browserRow(sid)).toMatchObject({ signin_user_id: userId });
  return sid;
}

const closeFrame = (sid: string) => deviceFrame("browser.close", sid);

describe("MD-03: a page closes when its member loses access, or when the policy turns the browser off", () => {
  it("the member's session gets wider than them and the device owner: `browser.close { access_lost }`", async () => {
    const sid = await signedInSession(mia, miaId);
    await setAudience(mia, sid, { kind: "project" });
    expect(await closeFrame(sid)).toEqual({ type: "browser.close", sessionId: sid, reason: "access_lost" });
  });

  it("the member loses the device (grant removed): `browser.close { access_lost }`", async () => {
    const sid = await signedInSession(mia, miaId);
    const res = await owen.request("DELETE", `/api/v1/devices/${dId}/grants/user/${miaId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    try {
      expect(await closeFrame(sid)).toEqual({ type: "browser.close", sessionId: sid, reason: "access_lost" });
    } finally {
      await shareDevice(owen, dId, miaId);
    }
  });

  it("a page whose member keeps access is left alone by an unrelated access change", async () => {
    const sid = await signedInSession(mia, miaId);
    // Another person's grant changes: every subscription of the organization is re-decided, Mia keeps hers.
    const res = await owen.request("DELETE", `/api/v1/devices/${dId}/grants/user/${piaId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await shareDevice(owen, dId, piaId);
    await sleep(800);
    expect(d.frames.some((f) => f.type === "browser.close" && f.sessionId === sid)).toBe(false);
  });

  it("the policy turns the browser off: every open page of the organization gets `browser.close { policy }`", async () => {
    const { sid: plain } = await askedSessionWithPage(mia);
    const signed = await signedInSession(mia, miaId);
    expect((await ada.request("PUT", "/api/v1/work-zone-policy", { allowBrowser: false })).status).toBe(200);
    try {
      for (const sid of [plain, signed]) {
        expect(await closeFrame(sid)).toEqual({ type: "browser.close", sessionId: sid, reason: "policy" });
      }
    } finally {
      expect((await ada.request("PUT", "/api/v1/work-zone-policy", { allowBrowser: true })).status).toBe(200);
    }
    // Another policy change (the browser stays on) closes nothing.
    const { sid: later } = await askedSessionWithPage(mia);
    expect((await ada.request("PUT", "/api/v1/work-zone-policy", { allowFastMode: true })).status).toBe(200);
    await sleep(500);
    expect(d.frames.some((f) => f.type === "browser.close" && f.sessionId === later)).toBe(false);
  });

  it("the member is deactivated: their loaded sign-in is gone and the device is told `browser.close { access_lost }`", async () => {
    const sid = await signedInSession(pia, piaId);
    const res = await ada.request("POST", `/api/v1/members/${piaId}/deactivate`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await closeFrame(sid)).toEqual({ type: "browser.close", sessionId: sid, reason: "access_lost" });
  });
});

/** Owen's device says hello again (a new link, or a restarted daemon), with `opts` in its hello. */
async function reconnect(opts: { browserPages?: Array<{ sessionId: string; signedIn: boolean }> } = {}) {
  await d.close();
  d = await FakeDevice.connect(stack.baseUrl, dToken, undefined, {
    browser: { version: 1, optIn: true },
    ...opts,
  });
}

const loadedAudit = async (sid: string) =>
  (
    await su.query(
      "select 1 from app.audit_events where action = 'work_browser.signin_loaded' and session_id = $1",
      [sid],
    )
  ).rowCount ?? 0;

describe("MD-01: the page rows are reconciled with what the device holds", () => {
  it("the device's close of a signed-in page clears the loaded sign-in with it", async () => {
    const { sid, promptId } = await miasSignInSession();
    await sealFor(miaId, sid);
    expect((await load(sid, promptId)).ok).toBe(true);
    expect(await browserRow(sid)).toMatchObject({ signin_user_id: miaId, signin_id: expect.any(String) });
    expect(await loadedAudit(sid)).toBe(1);
    d.browserEvent(sid, { kind: "closed", origin: ORIGIN, promptId });
    await eventually(async () => (await browserRow(sid))?.state === "closed" || undefined);
    expect(await browserRow(sid)).toMatchObject({ signin_id: null, signin_user_id: null });
  });

  it("closing the link while a load waits rolls back the page and the loaded audit", async () => {
    const { sid, promptId } = await miasSignInSession();
    const signinId = await sealFor(miaId, sid);
    // Hold the exact row until the live handler has reached the load. The signed
    // device check runs again after this wait, before the transaction commits.
    let blocked: { pid: number; started: string };
    try {
      await su.query("begin");
      try {
        const held = await su.query("select id from app.work_browser_signins where id = $1 for update", [
          signinId,
        ]);
        expect(held.rowCount).toBe(1);
        d.send({
          type: "browser.signin.load",
          requestId: randomUUID(),
          sessionId: sid,
          promptId,
          origin: ORIGIN,
        });
        blocked = await eventually(async () => {
          const waiting = await su.query<{ pid: number; started: string }>(
            `select pid, xact_start::text as started from pg_stat_activity
             where datname = current_database() and pg_backend_pid() = any(pg_blocking_pids(pid))`,
          );
          return waiting.rowCount === 1 ? waiting.rows[0] : undefined;
        });
        await d.close();
      } finally {
        await su.query("rollback");
      }
      // An empty page before the waiting transaction finishes proves nothing.
      await eventually(async () => {
        const live = await su.query(
          "select 1 from pg_stat_activity where pid = $1 and xact_start = $2::timestamptz",
          [blocked.pid, blocked.started],
        );
        return live.rowCount === 0;
      });
      expect(await loadedAudit(sid)).toBe(0);
      await eventually(async () => (await browserRow(sid))?.signin_user_id === null || undefined);
      expect(await browserRow(sid)).toMatchObject({ signin_id: null, signin_user_id: null });
    } finally {
      await reconnect();
    }
  });

  it("hello: pages the device no longer has are closed, a sign-in it no longer holds is cleared, one it holds stays", async () => {
    const page = async (signedIn: string | null, lease = false) => {
      const { sid } = await askedSessionWithPage(mia);
      await su.query(
        `update app.work_browsers set signin_user_id = $2,
           lease_id = case when $3 then gen_random_uuid() end,
           controller_user_id = case when $3 then $4::uuid end,
           lease_expires_at = case when $3 then now() + interval '10 minutes' end
         where work_session_id = $1`,
        [sid, signedIn, lease, miaId],
      );
      return sid;
    };
    const gone = await page(null);
    const unloaded = await page(miaId);
    const held = await page(miaId);
    const leased = await page(null, true);
    const unknown = await page(null);
    const kept = await page(null);
    // A page of another device of the organization is never touched by this device's hello.
    const adaDevice = await pairDevice(stack, ada, "Ada's box");
    const a = await FakeDevice.connect(stack.baseUrl, adaDevice.token, undefined, {
      browser: { version: 1, optIn: true },
    });
    a.send({
      type: "projects.sync",
      projects: [{ localId: "api", name: "api", gitRemote: null, defaultBranch: "main" }],
    });
    await a.next((f) => f.type === "projects.ack");
    const adaProject = ((await ada.request("GET", "/api/v1/projects")).body!.projects as Json[]).find(
      (p) => p.name === "api",
    )!.id as string;
    const other = await startSession(ada, a, adaProject);
    a.browserEvent(other, { kind: "opened", origin: ORIGIN });
    await eventually(async () => (await browserRow(other))?.state === "open" || undefined);

    await reconnect({
      browserPages: [
        { sessionId: unloaded, signedIn: false },
        { sessionId: held, signedIn: true },
        { sessionId: unknown, signedIn: true },
        { sessionId: kept, signedIn: false },
      ],
    });
    await eventually(async () => (await browserRow(gone))?.state === "closed" || undefined);
    expect(await browserRow(gone)).toMatchObject({ state: "closed", signin_user_id: null });
    expect(await browserRow(leased)).toMatchObject({
      state: "closed",
      lease_id: null,
      controller_user_id: null,
      lease_expires_at: null,
    });
    expect(await browserRow(unloaded)).toMatchObject({
      state: "open",
      signin_user_id: null,
      signin_id: null,
    });
    expect(await browserRow(held)).toMatchObject({ state: "open", signin_user_id: miaId });
    expect(await browserRow(kept)).toMatchObject({ state: "open", signin_user_id: null });
    expect(await browserRow(other)).toMatchObject({ state: "open" });
    // A sign-in the device says it holds but the API never recorded: the device drops that page unsaved.
    expect(await deviceFrame("browser.close", unknown)).toEqual({
      type: "browser.close",
      sessionId: unknown,
      reason: "revoked",
    });
    const closedAudit = await su.query(
      "select metadata from app.audit_events where action = 'work_browser.closed' and resource_id = $1",
      [gone],
    );
    expect(closedAudit.rows.map((r) => r.metadata)).toEqual([{ origin: ORIGIN, endReason: "crashed" }]);
    await a.close();
  });

  it("hello without a page report: the pages of sessions no longer alive on the device are closed", async () => {
    const { sid: alive } = await askedSessionWithPage(mia);
    const { sid: dead } = await askedSessionWithPage(mia);
    await d.close();
    d = await FakeDevice.connect(stack.baseUrl, dToken, [alive], { browser: { version: 1, optIn: true } });
    await eventually(async () => (await browserRow(dead))?.state === "closed" || undefined);
    expect(await browserRow(alive)).toMatchObject({ state: "open" });
  });
});
