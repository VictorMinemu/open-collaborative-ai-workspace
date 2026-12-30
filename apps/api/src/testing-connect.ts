import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, type ConnectorAccountAudience } from "@ocw/contracts";
import { expect } from "vitest";
import { createSharedAccount } from "./modules/connectors";
import { finishFixtureTurns, type TestClient } from "./testing";
import {
  authorize,
  type ConnectorsStack,
  callback,
  type Json,
  join,
  ok,
  type Res,
  registerConnector,
  startConnectorsStack,
} from "./testing-connectors";

/**
 * Phase 07.41 (D-01 … D-03; CC-10 … CC-12): the shared fixture of the connect-by-talking integration tests. Real
 * PostgreSQL + Redis, the in-process fake OAuth-protected MCP server reached only through the egress guard
 * (`startConnectorsStack`), and the Agent Channel cell token.
 *
 * Cast (organization A): Víctor (`s.victor`, admin); Ana and Ben are standard members; Nova is Ana's personal agent
 * (`novaDm` is their DM); Soporte is a team bot Víctor creates, a member of the private channel #support that Ana and
 * Ben both read. Eve (`s.eve`) is in organization B.
 */

export const CONNECT_CELL_TOKEN = "ocw-test-cell-token-connect-by-talking-0123456789abcd";
export const CONNECT_TOOL = BUILTIN_TOOLS.connect;
export const CONNECTIONS_TOOL = BUILTIN_TOOLS.connections;

export interface ConnectFixture {
  s: ConnectorsStack;
  ana: TestClient;
  anaId: string;
  ben: TestClient;
  benId: string;
  novaId: string;
  novaDm: string;
  soporteId: string;
  supportChannel: string;
  /** POST `/agent-channel/v1${path}` with the cell token. */
  cell(path: string, body: unknown, headers?: Record<string, string>): Promise<Res>;
  /**
   * `who` writes in `conversationId` (mentioning `agentId` when asked); answers `agentId`'s one delivered turn event,
   * with `ocw_connect` and `ocw_connections` on the stored turn unless `withTool` is false (then `tool`, by default
   * `ocw_connect`, is removed from it).
   */
  turnOf(
    who: TestClient,
    conversationId: string,
    agentId: string,
    opts?: { mention?: boolean; text?: string; withTool?: boolean; tool?: string },
  ): Promise<Json>;
  /** `ocw_connect` on the turn `ev` (its event and agent ids) with `body`'s other fields. */
  connect(ev: Json, body: Json): Promise<Res>;
  /** `ocw_connections` on the turn `ev` (its event and agent ids) with `body`'s other fields (07.41-13). */
  connections(ev: Json, body: Json): Promise<Res>;
  /** The platform cards in `conversationId` (its threads included), oldest first. */
  cardsIn(conversationId: string, kind?: string): Promise<Json[]>;
  /** Every `connect_requests` row of the organization (superuser read), oldest first. */
  requests(): Promise<Json[]>;
  /** `GET /api/v1/cards/:messageId` as `who`. */
  readCard(who: TestClient, messageId: string): Promise<Res>;
  /** The admin registers a per-member sign-in server named `name` on the fake (pre-registered client by default). */
  registerService(name: string, extra?: Json): Promise<Json>;
  /** `POST /api/v1/connect/:requestId/sign-in {actionHash}` as `who` (07.41-05: the sign-in tap). */
  tap(who: TestClient, requestId: string, actionHash: string): Promise<Res>;
  /**
   * The asker's tap on the connect card `cardMessageId` (07.41-05): reads `who`'s own view of the card, taps its
   * sign-in with the view's request id and action hash, and answers the authorize URL (fails on anything but 200).
   */
  signInViaCard(who: TestClient, cardMessageId: string): Promise<string>;
  /** Plays the browser after the tap: the fake's authorize, then the API callback with `who`'s session (no follow). */
  finishSignIn(who: TestClient | null, authorizeUrl: string): Promise<{ status: number; location: string }>;
  /** The sign-in flow records waiting in Redis, parsed (test-only: they hold a PKCE verifier). */
  flowRecords(): Promise<Json[]>;
  stop(): Promise<void>;
}

export async function startConnectFixture(
  env: Record<string, string> = {},
  stack?: ConnectorsStack,
): Promise<ConnectFixture> {
  const s = stack ?? (await startConnectorsStack({ env: { OCW_CELL_TOKEN: CONNECT_CELL_TOKEN, ...env } }));
  try {
    const [ana, anaId] = await join(s, "ana@example.test", "Ana Ruiz");
    const [ben, benId] = await join(s, "ben@example.test", "Ben Ortega");
    const nova = await ok(ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
    const novaId = nova.agent.id as string;
    const novaDm = nova.dmId as string;
    const soporteId = (
      await ok(
        s.victor.request("POST", "/api/v1/agents", {
          name: "Soporte",
          username: "soporte",
          instructions: "You are Soporte.",
          modelProvider: "mock",
          modelId: "mock-1",
        }),
      )
    ).id as string;
    await s.su.query("update app.agents set status = 'ready' where id = any($1)", [[novaId, soporteId]]);
    const supportChannel = (
      await ok(s.victor.request("POST", "/api/v1/channels", { name: "support", visibility: "private" }))
    ).id as string;
    for (const member of [
      { kind: "agent", id: soporteId },
      { kind: "user", id: anaId },
      { kind: "user", id: benId },
    ]) {
      await ok(s.victor.request("POST", `/api/v1/channels/${supportChannel}/members`, member));
    }

    const cell = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Res> => {
      const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CONNECT_CELL_TOKEN}`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
    };

    return {
      s,
      ana,
      anaId,
      ben,
      benId,
      novaId,
      novaDm,
      soporteId,
      supportChannel,
      cell,
      async turnOf(who, conversationId, agentId, opts = {}) {
        await s.su.query("delete from app.agent_usage_daily");
        await finishFixtureTurns(s.stack, s.su, conversationId);
        const msg = await ok(
          who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
            body: opts.text ?? `conecta mi servicio ${randomUUID().slice(0, 6)}`,
            ...(opts.mention ? { mentions: [{ kind: "agent", id: agentId }] } : {}),
          }),
        );
        const rows = (
          await s.su.query(
            "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
            [`cell:${s.orgA}`, msg.id, agentId],
          )
        ).rows;
        expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
        const ev = rows[0]?.payload as Json;
        if (opts.withTool === false) {
          await s.su.query("update app.agent_turns set tools = array_remove(tools, $2) where event_id = $1", [
            ev.eventId,
            opts.tool ?? CONNECT_TOOL,
          ]);
        } else {
          for (const tool of [CONNECT_TOOL, CONNECTIONS_TOOL]) {
            await s.su.query(
              "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
              [ev.eventId, tool],
            );
          }
        }
        return ev;
      },
      connect: (ev, body) => cell("/connect", { eventId: ev.eventId, agentId: ev.agent.id, ...body }),
      connections: (ev, body) => cell("/connections", { eventId: ev.eventId, agentId: ev.agent.id, ...body }),
      async cardsIn(conversationId, kind) {
        return (
          await s.su.query(
            `select c.message_id, c.kind, c.title, c.fields, c.platform_owned, c.status, c.status_label, m.body,
                    m.thread_id, m.conversation_id
               from app.message_cards c join app.messages m on m.id = c.message_id
              where (m.conversation_id = $1
                     or m.conversation_id in (select id from app.conversations where parent_conversation_id = $1))
                ${kind ? "and c.kind = $2" : ""}
              order by m.created_at`,
            kind ? [conversationId, kind] : [conversationId],
          )
        ).rows as Json[];
      },
      async requests() {
        return (
          await s.su.query(
            "select * from app.connect_requests where organization_id = $1 order by created_at",
            [s.orgA],
          )
        ).rows as Json[];
      },
      readCard: (who, messageId) => who.request("GET", `/api/v1/cards/${messageId}`),
      // Allowed in personal agents, as a service the company installs for its people is (ADR-0182).
      registerService: (name, extra = {}) => registerConnector(s, { name, personalAllowed: true, ...extra }),
      tap: (who, requestId, actionHash) =>
        who.request("POST", `/api/v1/connect/${requestId}/sign-in`, { actionHash }),
      async signInViaCard(who, cardMessageId) {
        const view = (await ok(who.request("GET", `/api/v1/cards/${cardMessageId}`))).connect as
          | Json
          | undefined;
        expect(view, "the asker's sign-in view").toMatchObject({ viewerIsAsker: true, widget: "sign_in" });
        const started = await ok(
          who.request("POST", `/api/v1/connect/${view?.requestId}/sign-in`, {
            actionHash: view?.actionHash,
            // The company's own connection: the person ticks its address first (ADR-0194).
            ...(view?.confirm ? { confirmed: true } : {}),
          }),
        );
        expect(Object.keys(started)).toEqual(["authorizeUrl"]);
        return started.authorizeUrl as string;
      },
      finishSignIn: async (who, authorizeUrl) => callback(s, await authorize(s, authorizeUrl), who),
      async flowRecords() {
        const redis = s.stack.built.core.bus.pub;
        const keys = await redis.keys("ocw:conn:oauth:*");
        const values = await Promise.all(keys.map((k) => redis.get(k)));
        return values.flatMap((v) => (v ? [JSON.parse(v) as Json] : []));
      },
      stop: () => s.stop(),
    };
  } catch (err) {
    await s.stop().catch(() => {});
    throw err;
  }
}

/** The "Zendesk" key service each fixture registers once (07.41-13). */
const zendeskOf = new WeakMap<ConnectFixture, Json>();

/**
 * 07.41-13: a shared organization account on the "Zendesk" key service (registered by the admin on first use), created
 * through 07.40's `createSharedAccount` as Víctor (the admin) with `audience` and `label`. Answers the server and the
 * new account's row (superuser read). No provider is reached: a key account is sealed as given.
 */
export async function seedSharedZendesk(
  f: ConnectFixture,
  p: { audience: Extract<ConnectorAccountAudience, { kind: "company" | "units" | "people" }>; label: string },
): Promise<{ server: Json; account: Json }> {
  const { s } = f;
  let server = zendeskOf.get(f);
  if (!server) {
    server = await ok(
      s.victor.request("POST", "/api/v1/mcp-servers", {
        name: "Zendesk",
        transport: "streamable-http",
        url: `${s.fakeBase}/zendesk/mcp`,
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
      }),
    );
    zendeskOf.set(f, server);
  }
  const zendesk = server;
  const { core } = s.stack.built;
  const created = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
    createSharedAccount(tx, core, {
      serverId: zendesk.id,
      label: p.label,
      audience: p.audience,
      method: "secret",
      bundle: { kind: "secret", value: "zendesk-team-key-CANARY", serverUrl: zendesk.url },
      createdBy: s.victorId,
      checkedUrl: zendesk.url,
    }),
  );
  const account = (await s.su.query("select * from app.connector_accounts where id = $1", [created.id]))
    .rows[0] as Json;
  return { server: zendesk, account };
}
