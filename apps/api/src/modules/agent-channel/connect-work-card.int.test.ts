import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectReaderView } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
import type { TestClient } from "../../testing";
import { type ConnectFixture, seedSharedZendesk, startConnectFixture } from "../../testing-connect";
import {
  assertNoGlobalFetch,
  authorize,
  insertConnectorAccount,
  type Json,
  ok,
  type Res,
  registerConnector,
} from "../../testing-connectors";
import { pairDevice, shareDevice } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import {
  type ConnectAnswer,
  type ConnectInput,
  type ConnectionsAnswer,
  type ConnectionsInput,
  startConnect,
  startConnections,
  type WorkPromptOrigin,
} from ".";
import { sessionRouteOf } from "./connect-card";
import { postApprovedConnectCard } from "./connector-cards";

/**
 * 07.42-19 (ADR-0117 §6; D-04, CC-23): a session's connect card as each viewer may see it, every decision of its author
 * and the way back from the sign-in. Real PostgreSQL and Redis, the in-process OAuth service and a key service.
 *
 * Víctor (admin) owns the device and creates the sessions. Ana and Ben, standard members, may use the device, so they
 * read its sessions; Sam may not. Eve is in organization B.
 */

const KEY = "synthetic-key-that-the-fake-accepts-000001";

let f: ConnectFixture;
let keyed: Server;
let deviceId: string;
const unit = { soporte: "", ventas: "" };

const core = () => f.s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await f.s.su.query(text, values)).rows as Json[];
const web = () => core().env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "");

// ---------------------------------------------------------------- a session, its prompts and their cards

/** A running session of Víctor's on the shared device, in a folder of its own. */
async function newSession(): Promise<string> {
  const [project, conversation, session] = [randomUUID(), randomUUID(), randomUUID()];
  await q(
    "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, $4, 'repo')",
    [project, f.s.orgA, deviceId, randomUUID()],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, name) values ($1, $2, 'work_session', 'ws')",
    [conversation, f.s.orgA],
  );
  await q(
    `insert into app.work_sessions
       (id, organization_id, conversation_id, project_id, device_id, title, created_by, status)
     values ($1, $2, $3, $4, $5, 'T', $6, 'running')`,
    [session, f.s.orgA, conversation, project, deviceId, f.s.victorId],
  );
  return session;
}

let prompts = 0;
async function promptOf(
  author: string,
  over: { sessionId?: string; tainted?: boolean } = {},
): Promise<WorkPromptOrigin> {
  const promptId = randomUUID();
  const workSessionId = over.sessionId ?? (await newSession());
  prompts += 1;
  await q("update app.work_prompts set status = 'completed' where work_session_id = $1", [workSessionId]);
  await q(
    `insert into app.work_prompts
       (id, organization_id, work_session_id, author_user_id, body, status, position, permission_mode, tainted)
     values ($1, $2, $3, $4, 'do it', 'running', $5, 'default', $6)`,
    [promptId, f.s.orgA, workSessionId, author, prompts, over.tainted ?? false],
  );
  return { kind: "work_prompt", organizationId: f.s.orgA, authorUserId: author, workSessionId, promptId };
}

async function cardOf(answer: Promise<ConnectAnswer | ConnectionsAnswer>, widget: string): Promise<Json> {
  const got = await answer;
  expect(got, JSON.stringify(got)).toMatchObject({ kind: "card", widget });
  return requestRow((got as { requestId: string }).requestId);
}
const connectCard = (origin: WorkPromptOrigin, input: ConnectInput, widget = "sign_in") =>
  cardOf(startConnect(core(), createPermissionService(core()), origin, input), widget);
const connectionsCard = (origin: WorkPromptOrigin, input: ConnectionsInput, widget = "confirm") =>
  cardOf(startConnections(core(), createPermissionService(core()), origin, input), widget);
const anaCard = async (service: string, input: Omit<ConnectInput, "service"> = {}, widget = "sign_in") =>
  connectCard(await promptOf(f.anaId), { service, ...input }, widget);

const requestRow = async (id: string) =>
  (await q("select * from app.connect_requests where id = $1", [id]))[0] as Json;
const record = async (id: string) =>
  (await q("select * from app.connect_session_cards where request_id = $1", [id]))[0] as Json;
const accountRow = async (id: string) =>
  (await q("select * from app.connector_accounts where id = $1", [id]))[0];
const audienceOf = async (accountId: string) =>
  (
    await q(
      "select kind || ':' || target_id as k from app.connector_account_audiences where account_id = $1 order by 1",
      [accountId],
    )
  ).map((r) => r.k as string);

const cardEventsOf = async (row: Json) =>
  Number(
    (
      await q(
        `select count(*)::int as n from app.stream_events
          where stream_id = $1 and payload->'event'->>'type' = 'connector.card' and payload->'event'->>'cardId' = $2`,
        [`ws:${row.work_session_id}`, row.id],
      )
    )[0]?.n,
  );

/** The decisions of a card as audited: each one in its session, never as a bot's. */
async function decisions(row: Json): Promise<Json[]> {
  const rows = await q(
    `select actor_kind, actor_id, user_id, agent_id, session_id, metadata from app.audit_events
      where action = 'connector.connect_decided' and resource_id = $1 order by occurred_at`,
    [row.id],
  );
  for (const { metadata, ...who } of rows) {
    expect(who).toEqual({
      actor_kind: "user",
      actor_id: row.asker_user_id,
      user_id: row.asker_user_id,
      agent_id: null,
      session_id: row.work_session_id,
    });
    expect(metadata.requestId).toBe(row.id);
  }
  return rows.map(({ metadata: { requestId: _id, ...rest } }) => rest);
}

// ---------------------------------------------------------------- what a browser does

const view = (who: TestClient, id: string): Promise<Res> => who.request("GET", `/api/v1/connect/${id}`);
const viewed = (who: TestClient, id: string) => ok(view(who, id));
const post = (who: TestClient, id: string, action: string, body: Json): Promise<Res> =>
  who.request("POST", `/api/v1/connect/${id}/${action}`, body);
const tap = (who: TestClient, row: Json) => post(who, row.id, "sign-in", { actionHash: row.action_hash });
const choose = (who: TestClient, row: Json, optionIds: string[]) =>
  post(who, row.id, "choose", { actionHash: row.action_hash, optionIds });
/** What an answer says: its status and body. The headers also carry the caller's own rate-limit count. */
const said = ({ status, body }: Res) => ({ status, body });
const codeOf = (res: Res) => `${res.status} ${res.body?.error?.code ?? ""}`;
const optionWith = (row: Json, value: Json): string => {
  const hit = (row.options as Json[]).find((o) =>
    Object.entries(value).every(([k, v]) => JSON.stringify(o.value?.[k]) === JSON.stringify(v)),
  );
  expect(hit, `${JSON.stringify(value)} in ${JSON.stringify(row.options)}`).toBeTruthy();
  return hit?.id as string;
};

/** Signs in from the card and answers where the browser ends. */
async function signedIn(who: TestClient, row: Json): Promise<string> {
  const { authorizeUrl } = await ok(tap(who, row));
  const done = await f.finishSignIn(who, authorizeUrl);
  expect(done.status).toBe(302);
  return done.location;
}

const wayBack = (row: Json) => `${web()}/work-zone/${row.work_session_id}?connect=${row.id}`;

/** Every decision route, with the card's own hash and a well-formed body. */
const everyRoute = (row: Json): Record<string, Json> => ({
  "sign-in": { actionHash: row.action_hash },
  secret: { actionHash: row.action_hash, value: KEY },
  choose: { actionHash: row.action_hash, optionIds: [row.options?.[0]?.id ?? "A".repeat(22)] },
  confirm: { actionHash: row.action_hash },
  cancel: { actionHash: row.action_hash },
  undo: { undoHash: row.undo_hash ?? row.action_hash },
  "connect-again": { actionHash: row.action_hash },
});

/** Runs `fn` while `userId` may not use the device, so reads none of its sessions. */
async function withoutSession(userId: string, fn: () => Promise<void>) {
  await q(
    "update app.device_grants set revoked_at = now() where device_id = $1 and principal_id = $2 and revoked_at is null",
    [deviceId, userId],
  );
  try {
    await fn();
  } finally {
    await shareDevice(f.s.victor, deviceId, userId);
  }
}

/**
 * What a chat or a bot would notice. Sealing an account also tells the cell to read its configuration again: ids only,
 * and it starts nothing, so it is left out.
 */
const chatWorld = async () =>
  (
    await q(
      `select (select count(*)::int from app.messages) as messages,
              (select count(*)::int from app.agent_turns) as turns,
              (select count(*)::int from app.work_prompts) - $1::int as prompts,
              (select count(*)::int from app.stream_events
                where (type like 'agent.%' or stream_id like 'cell:%') and type <> 'cell.config.changed') as cell`,
      [prompts],
    )
  )[0] as Json;

let quiet: Json | null = null;

beforeAll(async () => {
  f = await startConnectFixture();
  const handle = createFakeMcp({ token: KEY });
  keyed = createServer((req, res) => {
    if (!handle(req, res, new URL(req.url ?? "/", "http://fake-mcp"))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => keyed.listen(0, "127.0.0.1", resolve));
  await registerConnector(f.s, {
    name: "Holded",
    url: `http://fake-mcp:${(keyed.address() as AddressInfo).port}/mcp`,
    authMode: "per_member_secret",
    memberHeaderName: "Authorization",
    memberHeaderPrefix: "Bearer ",
    oauthClient: undefined,
  });
  for (const name of ["Notion", "Trello", "Figma", "Miro", "Coda", "Asana", "Dropbox"])
    await f.registerService(name);
  ({ deviceId } = await pairDevice(f.s.stack, f.s.victor, "Service host"));
  for (const userId of [f.anaId, f.benId]) await shareDevice(f.s.victor, deviceId, userId);
  const mk = async (kind: string, name: string, parentId: string | null) =>
    (await ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  const ops = await mk("department", "Ops", null);
  unit.soporte = await mk("team", "Soporte", ops);
  unit.ventas = await mk("team", "Ventas", ops);
  await ok(
    f.s.victor.request("POST", `/api/v1/units/${unit.soporte}/members`, { userId: f.benId, role: "member" }),
  );
}, 240_000);

beforeEach(async () => {
  await q("delete from app.connect_requests");
  await q("delete from app.connect_work_calls");
  await q("delete from app.connector_accounts");
  const redis = core().bus.pub;
  for (const key of await redis.keys("ocw:rl:*connect-*")) await redis.del(key);
  quiet = await chatWorld();
});

afterEach(async () => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
  // No decision on a session's card posts to a chat, reaches a bot or starts a turn or a prompt.
  if (quiet) expect(await chatWorld()).toEqual(quiet);
});

afterAll(async () => {
  try {
    await f?.stop();
  } finally {
    keyed?.closeAllConnections();
    await new Promise<void>((resolve) => (keyed ? keyed.close(() => resolve()) : resolve()));
  }
});

describe("the card as each viewer may see it", () => {
  it("the author gets the full card; the session's other readers one coarse line", async () => {
    const row = await anaCard("Notion", { account: "ana@private.test" });
    expect(await viewed(f.ana, row.id)).toMatchObject({
      viewerIsAsker: true,
      requestId: row.id,
      widget: "sign_in",
      state: "idle",
      service: "Notion",
      label: "ana@private.test",
      actionHash: row.action_hash,
      audience: { kind: "me" },
      supersededBy: null,
    });
    const line = {
      viewerIsAsker: false,
      widget: "sign_in",
      state: "idle",
      askerName: "Ana Ruiz",
      service: "Notion",
    };
    for (const reader of [f.ben, f.s.victor]) {
      const seen = await viewed(reader, row.id);
      expect(seen).toEqual(line);
      expect(ConnectReaderView.safeParse(seen).success).toBe(true);
    }
  });

  it("is never cached", async () => {
    const row = await anaCard("Notion");
    for (const who of [f.ana, f.ben, f.s.sam]) {
      const res = await fetch(`${f.s.stack.baseUrl}/api/v1/connect/${row.id}`, {
        headers: { cookie: who.cookieHeader },
      });
      await res.body?.cancel();
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("a change to an account: the reader learns what kind and how it ended, not which account or for whom", async () => {
    await seedSharedZendesk(f, { label: "soporte@", audience: { kind: "units", unitIds: [unit.soporte] } });
    const row = await connectionsCard(await promptOf(f.s.victorId), {
      action: "grant",
      service: "Zendesk",
      for: { kind: "teams", names: ["Ventas"] },
    });
    const line = { viewerIsAsker: false, askerName: expect.any(String), service: "Zendesk", change: "grant" };
    expect(await viewed(f.ben, row.id)).toEqual({ ...line, widget: "confirm", state: "idle" });
    await ok(post(f.s.victor, row.id, "confirm", { actionHash: row.action_hash }));
    const done = await viewed(f.ben, row.id);
    expect(done).toEqual({ ...line, widget: "receipt", state: "done", outcome: "granted" });
    expect(JSON.stringify(done)).not.toMatch(/soporte@|Ventas|[0-9a-f]{64}/u);
  });

  it("an address typed as the service never reaches another reader", async () => {
    // A card that asks a question first keeps the person's own words as its service.
    const row = await anaCard("Notion");
    const saying = (service: string) =>
      q("update app.connect_session_cards set service = $2 where request_id = $1", [row.id, service]);
    await saying("Trello ana@private.test https://x.test/?k=1");
    expect((await viewed(f.ben, row.id)).service).toBe("Trello");
    await saying("ana@private.test");
    expect((await viewed(f.ben, row.id)).service).toBe("…");
  });

  it("the same 404 for every id a person may not open", async () => {
    const row = await anaCard("Notion");
    const unknown = said(await view(f.ana, randomUUID()));
    expect(codeOf(unknown)).toBe("404 card_not_found");
    for (const who of [f.s.sam, f.s.eve]) expect(said(await view(who, row.id))).toEqual(unknown);
    await withoutSession(f.anaId, async () => {
      expect(said(await view(f.ana, row.id))).toEqual(unknown);
      expect((await viewed(f.ben, row.id)).viewerIsAsker).toBe(false);
    });
    expect((await viewed(f.ana, row.id)).viewerIsAsker).toBe(true);
  });

  it("a chat's request is not answered here, not even to its asker", async () => {
    quiet = null;
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    expect((await f.connect(ev, { service: "Notion" })).body).toMatchObject({ outcome: "card_posted" });
    const [row] = await f.requests();
    const unknown = said(await view(f.ana, randomUUID()));
    for (const who of [f.ana, f.ben]) expect(said(await view(who, row?.id))).toEqual(unknown);
  });

  it("an author who left the company reads Former member", async () => {
    const row = await anaCard("Notion");
    await q("update app.org_members set deactivated_at = now() where user_id = $1", [f.anaId]);
    try {
      expect((await viewed(f.ben, row.id)).askerName).toBe("Former member");
    } finally {
      await q("update app.org_members set deactivated_at = null where user_id = $1", [f.anaId]);
    }
  });

  it("a sign-in nobody finished reads as such, and its author may start it again", async () => {
    const row = await anaCard("Notion");
    await ok(tap(f.ana, row));
    expect((await viewed(f.ben, row.id)).state).toBe("pending");
    for (const [table, key] of [
      ["connect_requests", "id"],
      ["connect_session_cards", "request_id"],
    ])
      await q(`update app.${table} set updated_at = updated_at - interval '11 minutes' where ${key} = $1`, [
        row.id,
      ]);
    expect((await viewed(f.ben, row.id)).state).toBe("failed");
    expect(await viewed(f.ana, row.id)).toMatchObject({ error: { code: "vendor_cancel", retryable: true } });
    await ok(tap(f.ana, row));
  });

  it("a replaced card says so and links nowhere", async () => {
    const sessionId = await newSession();
    const old = await connectCard(await promptOf(f.anaId, { sessionId }), { service: "Notion" });
    await connectCard(await promptOf(f.anaId, { sessionId }), { service: "Notion" });
    expect(await viewed(f.ana, old.id)).toMatchObject({ state: "superseded", supersededBy: null });
    expect((await viewed(f.ben, old.id)).state).toBe("superseded");
    expect(codeOf(await tap(f.ana, old))).toBe("409 card_not_decidable");
  });
});

describe("who decides", () => {
  it("nobody but the author, on any route: a reader, an admin, an outsider and another organization get one 404", async () => {
    const row = await anaCard("Notion");
    const unknown = said(await tap(f.ana, { id: randomUUID(), action_hash: row.action_hash }));
    expect(codeOf(unknown)).toBe("404 card_not_found");
    for (const who of [f.ben, f.s.victor, f.s.sam, f.s.eve]) {
      for (const [route, body] of Object.entries(everyRoute(row)))
        expect(said(await post(who, row.id, route, body)), route).toEqual(unknown);
      expect(said(await who.request("GET", `/api/v1/connect/${row.id}/options?q=`))).toEqual(unknown);
    }
    expect(await requestRow(row.id)).toEqual(row);
    expect(await decisions(row)).toEqual([]);
  });

  it("not the author either once they lost the session, on any route; with it back, they do", async () => {
    const row = await anaCard("Notion");
    await withoutSession(f.anaId, async () => {
      for (const [route, body] of Object.entries(everyRoute(row)))
        expect(codeOf(await post(f.ana, row.id, route, body)), route).toBe("404 card_not_found");
      expect(codeOf(await f.ana.request("GET", `/api/v1/connect/${row.id}/options?q=`))).toBe(
        "404 card_not_found",
      );
    });
    expect(await requestRow(row.id)).toEqual(row);
    await ok(tap(f.ana, row));
  });

  it("an archived session is still read, so its card still answers its author", async () => {
    const mine = await insertConnectorAccount(f.s.su, {
      organization_id: f.s.orgA,
      server_id: (await seedSharedZendesk(f, { label: "x@", audience: { kind: "company" } })).server.id,
      custody: "member",
      owner_user_id: f.anaId,
      label: "mine",
    });
    const row = await connectionsCard(await promptOf(f.anaId), {
      action: "disconnect",
      service: "Zendesk",
      account: "mine",
    });
    await q("update app.work_sessions set status = 'archived' where id = $1", [row.work_session_id]);
    expect((await viewed(f.ben, row.id)).state).toBe("idle");
    expect(codeOf(await post(f.ben, row.id, "confirm", { actionHash: row.action_hash }))).toBe(
      "404 card_not_found",
    );
    await ok(post(f.ana, row.id, "confirm", { actionHash: row.action_hash }));
    expect(await accountRow(mine.id)).toBeUndefined();
    const [session] = await q("select status from app.work_sessions where id = $1", [row.work_session_id]);
    expect(session?.status).toBe("archived");
  });

  it("no expired card: 409, and everyone reads it as expired", async () => {
    const expired = async (row: Json, action: string, body: Json) => {
      await q("update app.connect_requests set expires_at = now() - interval '1 second' where id = $1", [
        row.id,
      ]);
      expect(codeOf(await post(f.ana, row.id, action, body))).toBe("409 card_expired");
      expect(await requestRow(row.id)).toMatchObject({ state: "expired" });
      expect(await viewed(f.ana, row.id)).toMatchObject({ state: "expired" });
      expect((await viewed(f.ben, row.id)).state).toBe("expired");
    };
    const signIn = await anaCard("Notion");
    await expired(signIn, "sign-in", { actionHash: signIn.action_hash });
    const key = await anaCard("Holded", {}, "secret");
    await expired(key, "secret", { actionHash: key.action_hash, value: KEY });
    const choice = await anaCard("Notion", { for: { kind: "company" } }, "choice");
    await expired(choice, "choose", { actionHash: choice.action_hash, optionIds: [choice.options[0].id] });
    expect(await q("select 1 from app.connector_accounts")).toEqual([]);
  });

  it("no other hash: 409, nothing moves", async () => {
    const row = await anaCard("Notion");
    expect(codeOf(await tap(f.ana, { ...row, action_hash: "0".repeat(64) }))).toBe("409 card_not_decidable");
    expect(await requestRow(row.id)).toEqual(row);
  });
});

describe("the sign-in", () => {
  it("seals the account for its author, turns the card into the receipt and lands back in the session", async () => {
    const row = await anaCard("Notion");
    const { authorizeUrl } = await ok(tap(f.ana, row));
    expect(await record(row.id)).toMatchObject({ widget: "sign_in", state: "pending" });
    const done = await f.finishSignIn(f.ana, authorizeUrl);
    expect(done).toEqual({ status: 302, location: wayBack(row) });

    const after = await requestRow(row.id);
    expect(after).toMatchObject({ widget: "receipt", state: "done", outcome: "connected", station: 8 });
    expect(await accountRow(after.account_id)).toMatchObject({
      custody: "member",
      owner_user_id: f.anaId,
      audience_kind: "owner",
      status: "connected",
    });
    expect(await viewed(f.ana, row.id)).toMatchObject({
      widget: "receipt",
      outcome: "connected",
      undo: { undoHash: after.undo_hash },
    });
    expect(await viewed(f.ben, row.id)).toEqual({
      viewerIsAsker: false,
      widget: "receipt",
      state: "done",
      outcome: "connected",
      askerName: "Ana Ruiz",
      service: "Notion",
    });
    // Posted, started and finished: one event each, and one audited decision.
    expect(await cardEventsOf(row)).toBe(3);
    expect(await decisions(row)).toEqual([{ widget: "sign_in", decision: "started" }]);
  });

  it("nothing a browser sends or a row holds moves the way back", async () => {
    const row = await anaCard("Trello");
    const evil = "https://evil.test/work-zone";
    const started = await f.ana.request(
      "POST",
      `/api/v1/connect/${row.id}/sign-in?return=${encodeURIComponent(evil)}&connect=x`,
      { actionHash: row.action_hash },
      { headers: { referer: evil, "x-forwarded-host": "evil.test", "x-forwarded-proto": "https" } },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    await q("update app.connect_requests set candidate = $2, service = $3, language = 'es' where id = $1", [
      row.id,
      JSON.stringify({ route: evil, return: evil }),
      "//evil.test",
    ]);
    const back = new URL(await authorize(f.s, String(started.body?.authorizeUrl)));
    back.searchParams.set("return", evil);
    back.searchParams.set("redirect_uri", evil);
    const res = await fetch(`${f.s.stack.baseUrl}${back.pathname}${back.search}`, {
      redirect: "manual",
      headers: { cookie: f.ana.cookieHeader, referer: evil, "x-forwarded-host": "evil.test" },
    });
    await res.body?.cancel();
    expect(res.headers.get("location")).toBe(wayBack(row));
  });

  it("a route is built from two ids and nothing else", () => {
    const [a, b] = [randomUUID(), randomUUID()];
    expect(sessionRouteOf(a, b)).toBe(`/work-zone/${a}?connect=${b}`);
    for (const bad of ["", "..", "//evil.test", `${a}/../..`, `${a}?x=1`, `${a}\n`, "javascript:alert(1)"]) {
      expect(sessionRouteOf(bad, b)).toBeNull();
      expect(sessionRouteOf(a, bad)).toBeNull();
    }
  });

  it("the provider's no fails the card and still lands in the session; Try again works", async () => {
    const row = await anaCard("Figma");
    f.s.fake.setScenario({ deny: true });
    expect(await signedIn(f.ana, row)).toBe(wayBack(row));
    expect(await viewed(f.ana, row.id)).toMatchObject({
      state: "failed",
      error: { code: "vendor_cancel", retryable: true },
    });
    expect(await viewed(f.ben, row.id)).not.toHaveProperty("error");
    f.s.fake.setScenario({});
    expect(await signedIn(f.ana, row)).toBe(wayBack(row));
    expect(await requestRow(row.id)).toMatchObject({ outcome: "connected" });
  });

  it("two taps at once start one sign-in", async () => {
    const row = await anaCard("Notion");
    const flows = (await f.flowRecords()).length;
    const taps = await Promise.all([tap(f.ana, row), tap(f.ana, row)]);
    expect(taps.map(codeOf).sort()).toEqual(["200 ", "409 card_not_decidable"]);
    expect((await f.flowRecords()).length).toBe(flows + 1);
    expect(await decisions(row)).toHaveLength(1);
  });

  it("the session lost while the sign-in is prepared: 404, no sign-in to finish, the card as it was", async () => {
    const row = await anaCard("Notion");
    const flows = (await f.flowRecords()).length;
    const { fake } = f.s;
    const { handle } = fake;
    let lost = false;
    fake.handle = (req, res, url) => {
      if (lost) return handle(req, res, url);
      lost = true;
      void q(
        "update app.device_grants set revoked_at = now() where device_id = $1 and principal_id = $2 and revoked_at is null",
        [deviceId, f.anaId],
      ).then(() => handle(req, res, url));
      return true;
    };
    try {
      const res = await tap(f.ana, row);
      expect(lost).toBe(true);
      expect(codeOf(res)).toBe("404 card_not_found");
    } finally {
      fake.handle = handle;
      await shareDevice(f.s.victor, deviceId, f.anaId);
    }
    expect((await f.flowRecords()).length).toBe(flows);
    expect(await requestRow(row.id)).toMatchObject({ widget: "sign_in", state: "idle" });
    expect(await decisions(row)).toEqual([]);
  });

  it("the session lost at the provider: the account is saved, the card finished, and the way back is Settings", async () => {
    const row = await anaCard("Miro");
    const { authorizeUrl } = await ok(tap(f.ana, row));
    await withoutSession(f.anaId, async () => {
      const { location } = await f.finishSignIn(f.ana, authorizeUrl);
      expect(new URL(location).pathname).toBe("/settings/connections");
    });
    expect(await requestRow(row.id)).toMatchObject({ state: "done", outcome: "connected" });
    expect(await viewed(f.ben, row.id)).toMatchObject({ state: "done", outcome: "connected" });
  });

  it("content read after the card was posted does not change what the tap approves", async () => {
    const row = await connectCard(await promptOf(f.s.victorId), {
      service: "Coda",
      account: "all@",
      for: { kind: "company" },
    });
    const before = await viewed(f.s.victor, row.id);
    await q("update app.work_sessions set mcp_tainted = true, tainted_at = now() where id = $1", [
      row.work_session_id,
    ]);
    await q("update app.work_prompts set tainted = true where id = $1", [row.prompt_id]);
    expect(await viewed(f.s.victor, row.id)).toEqual(before);
    await signedIn(f.s.victor, row);
    const { account_id } = await requestRow(row.id);
    expect(await accountRow(account_id)).toMatchObject({ custody: "org", audience_kind: "company" });
  });
});

describe("the key field", () => {
  it("a working key is sealed for the author; a wrong one stores nothing and can be tried again", async () => {
    const row = await anaCard("Holded", {}, "secret");
    const send = (value: string) => post(f.ana, row.id, "secret", { actionHash: row.action_hash, value });
    expect(codeOf(await send("not\nakey"))).toBe("400 invalid_key");
    expect(codeOf(await send("wrong-key"))).toBe("409 key_rejected");
    expect(await q("select 1 from app.connector_accounts")).toEqual([]);
    expect(await viewed(f.ana, row.id)).toMatchObject({ state: "failed", error: { code: "key_rejected" } });
    expect(await ok(send(KEY))).toEqual({ ok: true });
    const after = await requestRow(row.id);
    expect(after).toMatchObject({ widget: "receipt", outcome: "connected" });
    expect(await accountRow(after.account_id)).toMatchObject({ custody: "member", owner_user_id: f.anaId });
    expect(await decisions(row)).toEqual([
      { widget: "secret", decision: "rejected" },
      { widget: "secret", decision: "saved" },
    ]);
    const kept = await q(
      "select payload::text as t from app.stream_events where payload::text like $1 union all select metadata::text from app.audit_events where metadata::text like $1",
      [`%${KEY}%`],
    );
    expect(kept).toEqual([]);
  });

  it("two keys at once save one account", async () => {
    const row = await anaCard("Holded", {}, "secret");
    const send = () => post(f.ana, row.id, "secret", { actionHash: row.action_hash, value: KEY });
    expect((await Promise.all([send(), send()])).map(codeOf).sort()).toEqual([
      "200 ",
      "409 card_not_decidable",
    ]);
    expect(await q("select 1 from app.connector_accounts")).toHaveLength(1);
  });
});

describe("a choice", () => {
  it("the author's answer carries the same card on, after the prompt ended", async () => {
    const row = await anaCard("Notion", { for: { kind: "company" } }, "choice");
    await q("update app.work_prompts set status = 'completed', completed_at = now() where id = $1", [
      row.prompt_id,
    ]);
    expect(codeOf(await choose(f.ana, row, ["A".repeat(22)]))).toBe("400 unknown_option");
    const taps = await Promise.all([
      choose(f.ana, row, [row.options[0].id]),
      choose(f.ana, row, [row.options[0].id]),
    ]);
    expect(taps.map(codeOf).sort()).toEqual(["200 ", "409 card_not_decidable"]);
    expect(await viewed(f.ana, row.id)).toMatchObject({ widget: "sign_in", audience: { kind: "me" } });
    expect(await viewed(f.ben, row.id)).toMatchObject({ widget: "sign_in", state: "idle" });
    expect(await decisions(row)).toEqual([{ widget: "choice", decision: "chosen" }]);
  });

  it("a team: searched by the author alone, committed into the sign-in, undone only while the account is that one", async () => {
    const { victor } = f.s;
    const row = await connectCard(
      await promptOf(f.s.victorId),
      { service: "Asana", account: "team@", for: { kind: "ask" } },
      "choice",
    );
    expect(await ok(choose(victor, row, [optionWith(row, { pick: "teams" })]))).toEqual({ next: "card" });
    const asking = await requestRow(row.id);
    const search = (who: TestClient) => who.request("GET", `/api/v1/connect/${row.id}/options?q=sop`);
    expect(codeOf(await search(f.ben))).toBe("404 card_not_found");
    const found = await ok(search(victor));
    expect(found.options).toHaveLength(1);
    const { authorizeUrl } = await ok(choose(victor, asking, [found.options[0].id]));
    expect((await f.finishSignIn(victor, authorizeUrl)).location).toBe(wayBack(row));

    const receipt = await requestRow(row.id);
    expect(receipt).toMatchObject({ outcome: "connected" });
    expect(await audienceOf(receipt.account_id)).toEqual([`unit:${unit.soporte}`]);
    // Someone signed the account in again since: it is theirs to keep.
    await q("update app.connector_accounts set connected_at = now() + interval '1 second' where id = $1", [
      receipt.account_id,
    ]);
    const undo = await post(victor, row.id, "undo", { undoHash: receipt.undo_hash });
    expect(codeOf(undo)).toBe("409 changed_since");
    expect(await accountRow(receipt.account_id)).toBeTruthy();
    expect(await viewed(victor, row.id)).toMatchObject({ outcome: "connected", undo: null });
    expect((await decisions(row)).map((d) => d.decision)).toEqual(["chosen", "chosen", "started", "refused"]);
  });

  it("Ask an admin files nothing once the session is lost between the tap and the proposal", async () => {
    const row = await anaCard("Linear", { for: { kind: "company" } }, "choice");
    // The tap commits its decision first; the session goes in that same commit, before the proposal's transaction.
    await q(`create function app.test_lose_session() returns trigger language plpgsql security definer as $$
      begin
        update app.device_grants set revoked_at = now()
          where device_id = '${deviceId}' and principal_id = '${f.anaId}' and revoked_at is null;
        return null;
      end $$`);
    await q(`create trigger test_lose_session after update on app.connect_requests
      for each row when (new.state = 'pending') execute function app.test_lose_session()`);
    try {
      await ok(choose(f.ana, row, [optionWith(row, { kind: "ask_admin" })]));
    } finally {
      await q("drop trigger test_lose_session on app.connect_requests");
      await q("drop function app.test_lose_session()");
      await shareDevice(f.s.victor, deviceId, f.anaId);
    }
    expect(await q("select id from app.connector_proposals where proposer_user_id = $1", [f.anaId])).toEqual(
      [],
    );
    expect(await viewed(f.ana, row.id)).toMatchObject({ state: "failed", error: { code: "not_allowed" } });
  });

  it("Ask an admin files the author's proposal without a chat; its approval posts in none", async () => {
    const row = await anaCard("Linear", { for: { kind: "company" } }, "choice");
    expect(await ok(choose(f.ana, row, [optionWith(row, { kind: "ask_admin" })]))).toEqual({ next: "card" });
    const [proposal] = await q("select * from app.connector_proposals where proposer_user_id = $1", [
      f.anaId,
    ]);
    expect(proposal).toMatchObject({
      directory_id: "linear-mcp",
      status: "pending",
      conversation_id: null,
      agent_id: null,
    });
    expect(await viewed(f.ana, row.id)).toMatchObject({ widget: "receipt", outcome: "asked_admin" });
    expect(await viewed(f.ben, row.id)).toMatchObject({ widget: "receipt", outcome: "asked_admin" });
    const [server] = await q("select id from app.mcp_servers where name = 'Dropbox'");
    await q("update app.connector_proposals set status = 'approved', server_id = $2 where id = $1", [
      proposal?.id,
      server?.id,
    ]);
    await postApprovedConnectCard(core(), { organizationId: f.s.orgA, proposalId: proposal?.id });
    // `afterEach` compares every chat.
  });
});

describe("a change to an account", () => {
  const shared = async (unitIds: string[]) =>
    (await seedSharedZendesk(f, { label: "soporte@", audience: { kind: "units", unitIds } })).account;
  const both = () => [`unit:${unit.soporte}`, `unit:${unit.ventas}`].sort();
  const change = async (input: Omit<ConnectionsInput, "service">, tainted = false) =>
    connectionsCard(await promptOf(f.s.victorId, { tainted }), { service: "Zendesk", ...input });
  const ventas = { kind: "teams", names: ["Ventas"] } as const satisfies ConnectionsInput["for"];

  it("a grant applies once when tapped twice, and its Undo works once", async () => {
    const account = await shared([unit.soporte]);
    const row = await change({ action: "grant", for: ventas });
    const confirm = () => post(f.s.victor, row.id, "confirm", { actionHash: row.action_hash });
    expect((await Promise.all([confirm(), confirm()])).map(codeOf).sort()).toEqual([
      "200 ",
      "409 card_not_decidable",
    ]);
    expect(await audienceOf(account.id)).toEqual(both());
    const { undo_hash: undoHash } = await requestRow(row.id);
    const undo = () => post(f.s.victor, row.id, "undo", { undoHash });
    expect((await Promise.all([undo(), undo()])).map(codeOf).sort()).toEqual([
      "200 ",
      "409 card_not_decidable",
    ]);
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    expect(await viewed(f.ben, row.id)).toMatchObject({ outcome: "undone", change: "grant" });
    expect(await decisions(row)).toEqual([
      { widget: "confirm", decision: "confirmed" },
      { widget: "receipt", decision: "undone" },
    ]);
  });

  it("a day later there is no Undo", async () => {
    const account = await shared([unit.soporte, unit.ventas]);
    const row = await change({ action: "revoke", for: ventas });
    await ok(post(f.s.victor, row.id, "confirm", { actionHash: row.action_hash }));
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    await q("update app.connect_requests set undo_until = now() where id = $1", [row.id]);
    const { undo_hash: undoHash } = await requestRow(row.id);
    expect(codeOf(await post(f.s.victor, row.id, "undo", { undoHash }))).toBe("409 undo_expired");
    expect((await viewed(f.s.victor, row.id)).undo).toBeNull();
  });

  it("cancel closes the card and changes nothing", async () => {
    const account = await shared([unit.soporte]);
    const row = await change({ action: "grant", for: ventas });
    await ok(post(f.s.victor, row.id, "cancel", { actionHash: row.action_hash }));
    expect(codeOf(await post(f.s.victor, row.id, "confirm", { actionHash: row.action_hash }))).toBe(
      "409 card_not_decidable",
    );
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    expect((await viewed(f.ben, row.id)).state).toBe("cancelled");
    expect(await decisions(row)).toEqual([{ widget: "confirm", decision: "cancelled" }]);
  });

  it("a disconnect asks for the key again on Connect again; from outside content only for the author's own", async () => {
    for (const tainted of [false, true]) {
      const account = await shared([unit.soporte]);
      const row = await change({ action: "disconnect" }, tainted);
      await ok(post(f.s.victor, row.id, "confirm", { actionHash: row.action_hash }));
      expect(await accountRow(account.id)).toBeUndefined();
      const again = await post(f.s.victor, row.id, "connect-again", { actionHash: row.action_hash });
      if (tainted) {
        expect(codeOf(again)).toBe("403 outside_content");
        expect(await requestRow(row.id)).toMatchObject({ widget: "receipt", outcome: "disconnected" });
      } else {
        expect(again.status, JSON.stringify(again.body)).toBe(200);
        expect(await viewed(f.s.victor, row.id)).toMatchObject({
          widget: "secret",
          state: "idle",
          label: "soporte@",
          audience: { kind: "teams", names: ["Soporte"] },
        });
      }
    }
  });

  it("the author's own account: connect, undo, and connect again after outside content", async () => {
    const row = await connectCard(await promptOf(f.anaId, { tainted: true }), { service: "Dropbox" });
    expect(await signedIn(f.ana, row)).toBe(wayBack(row));
    const connected = await requestRow(row.id);
    await ok(post(f.ana, row.id, "undo", { undoHash: connected.undo_hash }));
    expect(await accountRow(connected.account_id)).toBeUndefined();
    await ok(post(f.ana, row.id, "connect-again", { actionHash: row.action_hash }));
    const again = await requestRow(row.id);
    expect(again).toMatchObject({ widget: "sign_in", state: "idle", tainted: true });
    expect(await signedIn(f.ana, again)).toBe(wayBack(row));
    expect((await decisions(row)).map((d) => d.decision)).toEqual([
      "started",
      "undone",
      "connect_again",
      "started",
    ]);
  });
});
