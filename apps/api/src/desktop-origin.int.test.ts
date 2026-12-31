import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { MeResponse, WS_AUTH_PROTOCOL_PREFIX, WS_PROTOCOL, workspaceOperation } from "@ocw/contracts";
import { decodeJwt } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "./testing";
import {
  connectWithProject,
  createTeamProject,
  grantWorkHost,
  pairDevice,
  startSession,
} from "./testing-workzone";

const origin = "ocw-app://workspace";
const login = "/api/auth/sign-in/email";
const signOut = "/api/auth/sign-out";
const credentials = { email: "first@example.test", password: randomUUID() };
let stack: TestStack;
let admin: TestClient;
let other: TestClient;
let otherId: string;
let db: pg.Client;
const upgrades = new Set<Duplex>();

beforeAll(async () => {
  // A personal agent needs a configured catalog. No model or cell is invoked.
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  stack.built.app.server.on("upgrade", (_req, socket) => {
    upgrades.add(socket);
    socket.once("close", () => upgrades.delete(socket));
  });
  admin = new TestClient(stack.baseUrl);
  expect(
    (
      await admin.request("POST", "/api/v1/setup", {
        ...credentials,
        name: "First",
        orgName: "Workspace",
        token: TEST_SETUP_TOKEN,
      })
    ).status,
  ).toBe(200);
  const email = "second@example.test";
  const invite = await admin.request("POST", "/api/v1/invitations", { email, role: "developer" });
  expect(invite.status).toBe(200);
  other = new TestClient(stack.baseUrl);
  const accepted = await other.request("POST", `/api/v1/invitations/${invite.body?.id}/accept`, {
    name: "Second",
    password: randomUUID(),
  });
  expect(accepted.status).toBe(200);
  otherId = MeResponse.parse((await other.request("GET", "/api/v1/me")).body).user.id;
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
});

afterAll(async () => {
  // Node's server.close does not own upgraded sockets. Release only this test's
  // private connections, including failed handshakes and interrupted assertions.
  for (const socket of upgrades) socket.destroy();
  try {
    await db?.end();
  } finally {
    await stack?.stop();
  }
});

async function desktop() {
  const client = new TestClient(stack.baseUrl, origin);
  const signed = await client.request("POST", login, credentials);
  expect(signed.status).toBe(200);
  expect(signed.headers.getSetCookie().some((value) => /;\s*httponly\b/i.test(value))).toBe(true);
  return client;
}

function upgrade(
  cookie: string,
  token?: string,
  options: {
    origin?: string;
    topic?: string;
    authorization?: string;
    secondToken?: string;
    path?: string;
  } = {},
): Promise<number | string> {
  return new Promise((resolve, reject) => {
    const protocols: string[] = [WS_PROTOCOL];
    if (token) protocols.push(WS_AUTH_PROTOCOL_PREFIX + token);
    if (options.secondToken) protocols.push(WS_AUTH_PROTOCOL_PREFIX + options.secondToken);
    const socket = new WebSocket(
      `${stack.baseUrl.replace(/^http/, "ws")}${options.path ?? "/ws"}`,
      protocols,
      {
        origin: options.origin ?? origin,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(options.authorization ? { authorization: options.authorization } : {}),
        },
        handshakeTimeout: 5000,
      },
    );
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("No upgrade decision"));
    }, 7000);
    const finish = (status: number | string) => {
      clearTimeout(timer);
      resolve(status);
    };
    socket.on("error", () => {
      clearTimeout(timer);
      reject(new Error("Socket failed"));
    });
    socket.once("unexpected-response", (req, res) => {
      // The ws client leaves a refused HTTP upgrade to its listener. Close the
      // response explicitly so Fastify can drain without a pending upgraded socket.
      finish(res.statusCode ?? 0);
      res.destroy();
      req.destroy();
    });
    socket.once("open", () => {
      if (socket.protocol !== WS_PROTOCOL) {
        socket.terminate();
        finish("wrong protocol");
        return;
      }
      if (!options.topic) {
        socket.once("close", () => finish(101));
        socket.close();
        return;
      }
      socket.send(JSON.stringify({ op: "sub", topic: options.topic, afterSeq: 0 }));
    });
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.topic === options.topic && ["subscribed", "err", "revoked"].includes(frame.op)) {
        socket.once("close", () => finish(frame.op));
        socket.close();
      }
    });
  });
}

describe("installed workspace authentication", () => {
  it("binds local project and control requests to the actual session, membership and organization", async () => {
    const first = await desktop();
    const separate = await desktop();
    const me = MeResponse.parse((await first.request("GET", "/api/v1/me")).body);
    const parts = [me.sessionId, me.user.id, me.organization.id];
    const proof = { "x-ocw-workspace": "installed", "x-ocw-viewer": parts.join(".") };
    for (const path of ["/api/v1/me/permissions", "/api/v1/work-projects", "/api/v1/work-sessions"]) {
      expect((await first.request("GET", path, undefined, { headers: proof })).status).toBe(200);
      expect((await first.request("GET", path)).status).toBe(403);
      expect((await separate.request("GET", path, undefined, { headers: proof })).status).toBe(403);
      for (const index of [0, 1, 2]) {
        const viewer = parts.map((id, i) => (i === index ? randomUUID() : id)).join(".");
        expect(
          (await first.request("GET", path, undefined, { headers: { ...proof, "x-ocw-viewer": viewer } }))
            .status,
        ).toBe(403);
      }
    }
    // ADR-0116: an unlisted query on a typed read, a malformed path and a denylisted route stay refused.
    for (const path of [
      "/api/v1/work-projects?next=x",
      "/api/v1/work-sessions/a%5cb/controls",
      "/api/v1/devices/pairings/lookup",
      "/api/v1/me/work-zone-preferences?next=x",
    ])
      expect((await first.request("GET", path, undefined, { headers: proof })).status).toBe(403);
    expect(
      (
        await first.request(
          "PATCH",
          `/api/v1/work-sessions/${randomUUID()}/settings`,
          { unsupported: true },
          { headers: proof },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await first.request("GET", "/api/v1/work-projects", undefined, {
          headers: { ...proof, origin: WEB_ORIGIN },
        })
      ).status,
    ).toBe(403);
    expect((await first.request("POST", signOut, {})).status).toBe(200);
    expect((await first.request("GET", "/api/v1/work-projects", undefined, { headers: proof })).status).toBe(
      401,
    );
  });
  it("reads real controls, the developer's own agent messages and both inboxes through shared reply contracts", async () => {
    const me = MeResponse.parse((await other.request("GET", "/api/v1/me")).body);
    const headers = {
      origin,
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": [me.sessionId, otherId, me.organization.id].join("."),
    };
    const checked = async (path: string) => {
      const full = `/api/v1/${path}`;
      const response = await other.request("GET", full, undefined, { headers });
      expect(response.status, path.split("/")[0]).toBe(200);
      expect(
        workspaceOperation("GET", full)?.reply.safeParse(response.body).success,
        path.split("/")[0],
      ).toBe(true);
    };
    for (const path of [
      "channels",
      "dms",
      "notifications?filter=all&limit=30",
      "approvals-inbox",
      "me/notices?tab=open",
      "agents/personal",
    ])
      await checked(path);
    const own = await other.request("POST", "/api/v1/agents/personal", {});
    expect(own.status).toBe(200);
    const agency = (own.body!.agent as { id: string }).id;
    const conversation = await other.request("POST", `/api/v1/agents/${agency}/chats`, {
      body: "Workspace checklist",
    });
    expect(conversation.status).toBe(200);
    const chat = (conversation.body!.chat as { id: string }).id;
    for (const path of [
      "agents/personal",
      `agents/${agency}/chats?archived=false`,
      `agent-chats/${chat}`,
      `conversations/${chat}/messages?limit=50`,
    ])
      await checked(path);
    const owner = MeResponse.parse((await admin.request("GET", "/api/v1/me")).body);
    const project = await createTeamProject(stack, admin, {
      name: "Planning",
      members: [{ userId: owner.user.id, role: "lead" }, { userId: otherId }],
    });
    const paired = await pairDevice(stack, admin, "Test desktop");
    const { device, projectId } = await connectWithProject(stack, admin, paired.token, {
      localId: "workspace",
      name: "Workspace",
    });
    try {
      expect(
        (await admin.request("PATCH", `/api/v1/devices/${paired.deviceId}`, { shared: true })).status,
      ).toBe(200);
      expect(
        (await admin.request("POST", `/api/v1/work-projects/${project.unitId}/repos`, { projectId })).status,
      ).toBe(200);
      await grantWorkHost(stack, admin, {
        deviceId: paired.deviceId,
        projectId,
        runtime: "claude-code",
        maxMode: "default",
      });
      const session = await startSession(other, device, projectId, { title: "Review activity" });
      for (const path of [
        "work-projects",
        `work-projects/${project.unitId}`,
        "work-sessions",
        `work-sessions/${session}`,
        `work-sessions/${session}/controls`,
      ])
        await checked(path);
    } finally {
      await device.close();
    }
  });
  // OCW-002, OCW-012, OCW-013: these writes and reads reach their owning modules from the installed
  // origin, which still decide them for the cookie owner. Nothing here is refused as an origin.
  it("hands the clock, card decisions, answers and member attachment reads to their owning modules", async () => {
    const me = MeResponse.parse((await other.request("GET", "/api/v1/me")).body);
    const headers = {
      origin,
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": [me.sessionId, otherId, me.organization.id].join("."),
    };
    const card = `/api/v1/cards/${randomUUID()}`;
    const tap = { action: "clock_in", clientKey: randomUUID(), source: "sidebar" };
    for (const [method, path, body] of [
      ["POST", "/api/v1/hr/clock", tap],
      ["GET", card, undefined],
      ["POST", `${card}/decision`, { outcome: "approved" }],
      ["POST", `${card}/answer`, { option: 0 }],
      ["GET", `/api/v1/attachments/${randomUUID()}/download?content=1`, undefined],
    ] as const) {
      const response = await other.request(method, path, body, { headers });
      expect(response.status, path).not.toBe(401);
      expect((response.body?.error as { code?: string } | undefined)?.code, path).not.toBe("invalid_origin");
    }
    // A field outside the clock contract is still refused at the installed boundary.
    const extra = await other.request(
      "POST",
      "/api/v1/hr/clock",
      { ...tap, personId: randomUUID() },
      { headers },
    );
    expect(extra.status).toBe(403);
    // Without the viewer proof the installed origin is refused before any module runs.
    const { "x-ocw-viewer": _, ...unbound } = headers;
    expect(
      (await other.request("POST", `${card}/decision`, { outcome: "approved" }, { headers: unbound })).status,
    ).toBe(403);
  });
  it("attributes a send once and refuses reads and writes after the channel owner removes access", async () => {
    const room = await admin.request("POST", "/api/v1/channels", {
      name: "workspace-members",
      visibility: "private",
    });
    const members = `/api/v1/channels/${room.body?.id}/members`;
    expect((await admin.request("POST", members, { kind: "user", id: otherId })).status).toBe(200);
    const profile = MeResponse.parse((await other.request("GET", "/api/v1/me")).body);
    const headers = {
      origin,
      "x-ocw-workspace": "installed",
      "x-ocw-viewer": [profile.sessionId, otherId, profile.organization.id].join("."),
    };
    const messages = `/api/v1/conversations/${room.body?.id}/messages`;
    const body = { body: "A workspace note", clientMessageId: randomUUID() };
    const read = () => other.request("GET", `${messages}?limit=50`, undefined, { headers });
    expect((await read()).status).toBe(200);
    expect((await other.request("POST", messages, { ...body, viewer: otherId }, { headers })).status).toBe(
      403,
    );
    for (let i = 0; i < 2; i++)
      expect([200, 201]).toContain((await other.request("POST", messages, body, { headers })).status);
    const page = await read();
    expect(page.body?.messages).toHaveLength(1);
    expect(page.body?.messages).toEqual([
      expect.objectContaining({ author: expect.objectContaining({ id: otherId }) }),
    ]);
    expect((await admin.request("DELETE", `${members}/user/${otherId}`)).status).toBe(200);
    expect([403, 404]).toContain((await read()).status);
    expect([403, 404]).toContain(
      (await other.request("POST", messages, { ...body, clientMessageId: randomUUID() }, { headers })).status,
    );
  });
  it("keeps installation invitations and sign-in independent from existing cookie owners", async () => {
    const invite = await admin.request("POST", "/api/v1/invitations", {
      email: "new-person@example.test",
      role: "developer",
    });
    const path = `/api/v1/invitations/${invite.body?.id}`;
    const client = new TestClient(stack.baseUrl, origin);
    const headers = { "x-ocw-workspace": "installed" };
    expect((await client.request("GET", path, undefined, { headers })).status).toBe(200);
    expect(
      (
        await client.request("GET", path, undefined, {
          headers: { ...headers, "x-ocw-viewer": randomUUID() },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await client.request(
          "POST",
          `${path}/accept`,
          { name: "New member", password: randomUUID() },
          { headers },
        )
      ).status,
    ).toBe(200);
    expect((await client.request("GET", path, undefined, { headers })).status).toBe(403);
    expect((await client.request("GET", "/api/v1/me")).status).toBe(200);
  });
  it("allows only the exact installed origin and listed routes for the shared login", async () => {
    const client = new TestClient(stack.baseUrl, origin);
    for (const path of ["/api/v1/setup/status", "/api/v1/auth/capabilities"]) {
      const res = await client.request("GET", path);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    }
    expect((await client.request("GET", "/api/v1/me")).status).toBe(401);
    expect((await client.request("GET", "/api/auth/token")).status).toBe(401);
    expect((await client.request("GET", "/api/v1/me/sessions")).status).toBe(403);
    expect(
      (await client.request("POST", login, { ...credentials, callbackURL: "https://foreign.invalid" }))
        .status,
    ).toBe(403);
    expect(client.cookieHeader.length).toBe(0);
  });
  it("does not mutate via null, prefix lookalikes, foreign origins or an unapproved referer", async () => {
    const signed = new TestClient(stack.baseUrl);
    expect((await signed.request("POST", login, credentials)).status).toBe(200);
    for (const value of [
      "null",
      `${origin}.invalid`,
      `${origin}/`,
      `${origin}:443`,
      "https://foreign.invalid",
    ]) {
      const rejected = await signed.request("POST", signOut, {}, { headers: { origin: value } });
      expect(rejected.status).toBe(403);
      expect(rejected.headers.has("access-control-allow-origin")).toBe(false);
    }
    expect(
      (await signed.request("POST", signOut, {}, { headers: { origin, referer: "https://foreign.invalid" } }))
        .status,
    ).toBe(403);
    expect((await signed.request("GET", "/api/v1/me")).status).toBe(200);
  });
  it("authenticates /me and reconnects with a fresh token after rejecting a signed expired token", async () => {
    const client = await desktop();
    const res = await client.request("GET", "/api/v1/me");
    expect(res.status).toBe(200);
    const me = MeResponse.parse(res.body);
    const topic = `user:${me.user.id}`;
    const jwt = await client.token();
    expect(await upgrade(client.cookieHeader, jwt, { topic })).toBe("subscribed");
    const { iss, sub, sid, org, ck } = decodeJwt(jwt);
    const now = Math.floor(Date.now() / 1000);
    const { token: expired } = await stack.built.core.identity.auth.api.signJWT({
      body: { payload: { iss, aud: iss, sub, sid, org, ck, iat: now - 1200, exp: now - 600 } },
    });
    expect(await upgrade(client.cookieHeader, expired)).toBe(401);
    expect(await upgrade(client.cookieHeader, await client.token(), { topic })).toBe("subscribed");
  });
  it("requires the current cookie and exactly one matching proof before any subscription", async () => {
    const first = await desktop(),
      second = await desktop();
    const jwt = await first.token(),
      foreign = await other.token();
    const cookie = first.cookieHeader;
    expect(await upgrade(cookie)).toBe(401);
    expect(await upgrade("", jwt)).toBe(401);
    expect(await upgrade(second.cookieHeader, jwt)).toBe(401);
    expect(await upgrade(cookie, foreign)).toBe(401);
    expect(await upgrade(cookie, jwt, { secondToken: foreign })).toBe(401);
    expect(await upgrade(cookie, jwt, { authorization: `Bearer ${foreign}` })).toBe(401);
    expect(
      (
        await first.request("GET", "/api/v1/me", undefined, {
          headers: { authorization: `Bearer ${foreign}` },
        })
      ).status,
    ).toBe(403);
    for (const value of ["null", `${origin}/login`, `${origin}.invalid`, "https://foreign.invalid"])
      expect(await upgrade(cookie, jwt, { origin: value })).toBe(403);
    expect(await upgrade("", jwt, { origin: WEB_ORIGIN })).toBe(101);
  });
  // ADR-0153: the installed app opens the same two live views as the web, with the same proof as its /ws.
  it("opens exactly the two live views, with the same proof as /ws", async () => {
    const first = await desktop();
    const second = await desktop();
    const jwt = await first.token();
    const cookie = first.cookieHeader;
    for (const base of ["/api/v1/live/browser", "/api/v1/live/work-browser"]) {
      const path = `${base}/${randomUUID()}`;
      expect(await upgrade(cookie, jwt, { path }), path).toBe(101);
      // No cookie, another session's cookie, another member's token, no token, a second proof: refused.
      expect(await upgrade("", jwt, { path })).toBe(401);
      expect(await upgrade(second.cookieHeader, jwt, { path })).toBe(401);
      expect(await upgrade(cookie, await other.token(), { path })).toBe(401);
      expect(await upgrade(cookie, undefined, { path })).toBe(401);
      expect(await upgrade(cookie, jwt, { path, secondToken: await other.token() })).toBe(401);
      for (const value of ["null", `${origin}.invalid`, "https://foreign.invalid"])
        expect(await upgrade(cookie, jwt, { path, origin: value })).toBe(403);
      // Nothing beside the route itself.
      for (const near of [`${path}?x=1`, `${path}/`, `${base}/nope`, base])
        expect([403, 404], near).toContain(await upgrade(cookie, jwt, { path: near }));
      // It is a socket, not a request the installed origin may make.
      expect((await first.request("POST", path, {})).status).toBe(403);
    }
  });
  // ADR-0203: a terminal is decided before the upgrade, so even good proof of a person who has none gets a 404.
  it("asks the same proof for a terminal, and tells its owner apart before the socket opens", async () => {
    const first = await desktop();
    const jwt = await first.token();
    const cookie = first.cookieHeader;
    const path = `/api/v1/live/work-terminal/${randomUUID()}`;
    expect(await upgrade(cookie, jwt, { path })).toBe(404);
    expect(await upgrade("", jwt, { path })).toBe(401);
    expect(await upgrade(cookie, await other.token(), { path })).toBe(401);
    expect(await upgrade(cookie, undefined, { path })).toBe(401);
    expect(await upgrade(cookie, jwt, { path, origin: "https://foreign.invalid" })).toBe(403);
    for (const near of [`${path}?x=1`, `${path}/`, "/api/v1/live/work-terminal"])
      expect([403, 404], near).toContain(await upgrade(cookie, jwt, { path: near }));
  });
  it("rechecks the exact live session after upgrade and before the first subscription", async () => {
    const client = await desktop();
    const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
    const jwt = await client.token();
    const socket = new WebSocket(
      `${stack.baseUrl.replace(/^http/, "ws")}/ws`,
      [WS_PROTOCOL, WS_AUTH_PROTOCOL_PREFIX + jwt],
      { origin, headers: { cookie: client.cookieHeader } },
    );
    let delivered = false;
    socket.on("message", () => {
      delivered = true;
    });
    try {
      await once(socket, "open", { signal: AbortSignal.timeout(5000) });
      await db.query("update auth.session set expires_at=now()-interval '1 minute' where id=$1", [
        me.sessionId,
      ]);
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
      socket.send(JSON.stringify({ op: "sub", topic: `user:${me.user.id}` }));
      expect((await closed)[0]).toBe(4401);
      expect(delivered).toBe(false);
    } finally {
      socket.terminate();
    }
  });
  it("ends cookie and socket authority together at sign-out", async () => {
    const client = await desktop();
    const jwt = await client.token(),
      cookie = client.cookieHeader;
    expect((await client.request("POST", signOut, {})).status).toBe(200);
    expect((await client.request("GET", "/api/v1/me")).status).toBe(401);
    expect((await client.request("GET", "/api/auth/token")).status).toBe(401);
    expect(await upgrade(cookie, jwt)).toBe(401);
  });
  it("rejects the old organization after a switch even with both memberships intact, then rejects revoked membership", async () => {
    const old = await other.token();
    const before = MeResponse.parse((await other.request("GET", "/api/v1/me")).body);
    const org = randomUUID();
    await db.query("insert into auth.organization (id,name,slug) values ($1,'Second',$2)", [
      org,
      `workspace-${org}`,
    ]);
    await db.query("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
      org,
      otherId,
    ]);
    await db.query(
      "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Second','admin')",
      [org, otherId],
    );
    await db.query("update auth.session set active_organization_id=$1 where id=$2", [org, before.sessionId]);
    const after = MeResponse.parse(
      (await other.request("GET", "/api/v1/me", undefined, { headers: { origin } })).body,
    );
    expect(after.organization.id).toBe(org);
    expect(await upgrade(other.cookieHeader, old)).toBe(401);
    const current = await other.token();
    expect(await upgrade(other.cookieHeader, current, { topic: `user:${otherId}` })).toBe("subscribed");
    expect(await upgrade(admin.cookieHeader, current)).toBe(401);
    await db.query(
      "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
      [org, otherId],
    );
    expect(await upgrade(other.cookieHeader, current)).toBe(401);
    expect((await other.request("GET", "/api/v1/me", undefined, { headers: { origin } })).status).toBe(401);
  });
});

describe("installed generic member requests (ADR-0116)", () => {
  async function bound() {
    const client = await desktop();
    const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
    const parts = [me.sessionId, me.user.id, me.organization.id];
    return { client, parts, proof: { "x-ocw-workspace": "installed", "x-ocw-viewer": parts.join(".") } };
  }

  it("answers an untyped member read and write exactly as the web origin does", async () => {
    const { client, proof } = await bound();
    expect(workspaceOperation("GET", "/api/v1/me/sessions")?.generic).toBe(true);
    const read = await client.request("GET", "/api/v1/me/sessions", undefined, { headers: proof });
    expect(read.status).toBe(200);
    const web = new TestClient(stack.baseUrl);
    expect((await web.request("POST", login, credentials)).status).toBe(200);
    const fromWeb = await web.request("GET", "/api/v1/me/sessions");
    expect(fromWeb.status).toBe(200);
    expect(Object.keys(read.body ?? {}).sort()).toEqual(Object.keys(fromWeb.body ?? {}).sort());
    expect(workspaceOperation("PATCH", "/api/v1/me/profile")?.generic).toBe(true);
    const statusText = `Writing ${randomUUID().slice(0, 8)}`;
    const write = await client.request("PATCH", "/api/v1/me/profile", { statusText }, { headers: proof });
    expect(write.status).toBe(200);
    const profile = await client.request("GET", "/api/v1/me/profile", undefined, { headers: proof });
    expect(profile.body).toMatchObject({ statusText });
  });

  it("refuses a wrong or missing viewer, a bearer credential and a denylisted route", async () => {
    const { client, parts, proof } = await bound();
    const path = "/api/v1/me/sessions";
    for (const index of [0, 1, 2]) {
      const viewer = parts.map((id, i) => (i === index ? randomUUID() : id)).join(".");
      const res = await client.request("GET", path, undefined, {
        headers: { ...proof, "x-ocw-viewer": viewer },
      });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: "invalid_origin" } });
    }
    expect((await client.request("GET", path)).status).toBe(403);
    expect(
      (
        await client.request("GET", path, undefined, {
          headers: { ...proof, authorization: `Bearer ${randomUUID()}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await client.request(
          "PATCH",
          "/api/v1/me/profile",
          { name: "X" },
          { headers: { ...proof, "x-ocw-viewer": undefined as unknown as string } },
        )
      ).status,
    ).toBe(403);
    for (const [method, denied] of [
      ["POST", "/api/v1/devices/pairings/lookup"],
      ["POST", "/api/v1/devices/enrollments"],
      ["GET", "/api/v1/runtime/version"],
      ["POST", `/api/v1/hooks/${randomUUID()}`],
    ] as const)
      expect(
        (await client.request(method, denied, method === "GET" ? undefined : {}, { headers: proof })).status,
        denied,
      ).toBe(403);
    // Malformed paths never reach a route.
    for (const malformed of ["/api/v1/me/sessions/..%2f..%2fme", "/api/v1/me/sessions?a=1&a=2"])
      expect((await client.request("GET", malformed, undefined, { headers: proof })).status, malformed).toBe(
        403,
      );
  });

  it("allows a CORS preflight for a generic write and keeps unauthenticated installed reads closed", async () => {
    const preflight = await fetch(`${stack.baseUrl}/api/v1/me/profile`, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "content-type,x-ocw-workspace,x-ocw-viewer,x-ocw-client",
      },
    });
    expect(preflight.status).toBeLessThan(300);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    const denied = await fetch(`${stack.baseUrl}/api/v1/devices/enrollments`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST" },
    });
    expect(denied.status).toBe(403);
    const anonymous = new TestClient(stack.baseUrl, origin);
    expect(
      (
        await anonymous.request("GET", "/api/v1/me/sessions", undefined, {
          headers: { "x-ocw-workspace": "installed" },
        })
      ).status,
    ).toBe(403);
  });
});
