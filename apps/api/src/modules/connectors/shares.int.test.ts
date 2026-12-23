import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  completeHostedSignIn,
  ensureAdvancedRequest,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../testing-advanced";
import {
  assertNoGlobalFetch,
  auditRows,
  type ConnectorsStack,
  connectOAuth,
  fails,
  insertConnectorAccount,
  type Json,
  join,
  ok,
  PRE_REGISTERED_CC,
  registerConnector,
  registerOrgConnector,
} from "../../testing-connectors";
import { confirmedVault } from "../../testing-vault";
import { ensureProviderServer } from "./advanced/servers";
import { accountCandidates, activeShare, type SharedAccountAudience, storeSharedAccount } from "./index";

/**
 * Member-account shares (07.4-10 Task 3; D-03, CONN-03): a member allows their own account (a connection or a personal
 * key) in one conversation they can read, after seeing the reader count; audited and revocable in one call. Plus the
 * registry-derived organization-B case for every connector and share route (WINDOWS #169).
 */

let s: ConnectorsStack;
let crm: Json;
let samOnly: Json;
let ops: string; // a private channel of 5: Víctor, Sam, Alex, Jo, Kai
let samAlexDm: string;
let key: Json;
let connectionId: string;
let share: Json;

const MOCK = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;

const isActive = (
  userId: string,
  conversationId: string,
  resourceKind: "connector" | "vault_item",
  resourceId: string,
) =>
  s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
    activeShare(tx, { userId, conversationId, resourceKind, resourceId }),
  );

/** The member's own accounts on a server, read from the one account table (07.40). */
const ownAccountRows = (serverId: string, userId: string) =>
  s.su.query(
    "select id from app.connector_accounts where server_id=$1 and custody='member' and owner_user_id=$2 order by connected_at, id",
    [serverId, userId],
  );

beforeAll(async () => {
  s = await startAdvancedStack();
  const [, joId] = await join(s, "jo@example.test", "Jo Diaz");
  const [, kaiId] = await join(s, "kai@example.test", "Kai Moe");
  crm = await registerConnector(s);
  samOnly = await registerConnector(s);
  expect((await connectOAuth(s, s.victor, crm.id)).status).toBe(302);
  connectionId = (await ownAccountRows(crm.id, s.victorId)).rows[0].id;
  expect((await connectOAuth(s, s.sam, samOnly.id)).status).toBe(302);
  const channel = await ok(
    s.victor.request("POST", "/api/v1/channels", { name: "ops", visibility: "private" }),
  );
  ops = channel.id;
  for (const id of [s.samId, s.alexId, joId, kaiId]) {
    await ok(s.victor.request("POST", `/api/v1/channels/${ops}/members`, { kind: "user", id }));
  }
  const dm = await ok(
    s.sam.request("POST", "/api/v1/dms", { participants: [{ kind: "user", id: s.alexId }] }),
  );
  samAlexDm = dm.id;
  key = await ok(
    confirmedVault(s.victor, "correct-horse-battery", "POST", "/api/v1/keychain", {
      scope: "personal",
      kind: "api_key",
      name: "ERP",
      value: "ERP-KEY-CANARY",
      allowedHosts: ["erp.example.com"],
    }),
    201,
  );
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(s);
});

afterAll(async () => {
  await s?.stop();
});

describe("allowing a member's account in one conversation", () => {
  it("previews the readers of a private channel of 5", async () => {
    expect(
      await ok(s.victor.request("GET", `/api/v1/member-account-shares/preview?conversationId=${ops}`)),
    ).toEqual({
      conversationId: ops,
      conversationName: "#ops",
      readers: 5,
      unbounded: false,
    });
  });

  it("allows his connection there: 201 with the reader count, audited, active", async () => {
    share = await ok(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: ops,
        resourceKind: "connector",
        resourceId: crm.id,
      }),
      201,
    );
    expect(share).toMatchObject({
      conversationId: ops,
      conversationName: "#ops",
      resourceKind: "connector",
      resourceId: connectionId,
      resourceName: crm.name,
      readersAtGrant: 5,
    });
    expect((await auditRows(s, s.orgA, ["member_account.shared"])).at(-1)).toMatchObject({
      user_id: s.victorId,
      metadata: { conversationId: ops, resourceKind: "connector", resourceId: connectionId, readers: 5 },
    });
    expect(await isActive(s.victorId, ops, "connector", connectionId)).toBe(true);
    // Only for that member: Sam has no share of his own there.
    expect(await isActive(s.samId, ops, "connector", connectionId)).toBe(false);
    const list = await ok(s.victor.request("GET", "/api/v1/member-account-shares"));
    expect(list.shares.map((x: Json) => x.id)).toEqual([share.id]);
  });

  it("a second active share of the same account in the same conversation is 409", async () => {
    await fails(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: ops,
        resourceKind: "connector",
        resourceId: crm.id,
      }),
      409,
      "share_exists",
    );
  });

  it("another member's connection, a conversation he cannot read, or a missing one → 404", async () => {
    await fails(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: ops,
        resourceKind: "connector",
        resourceId: samOnly.id,
      }),
      404,
    );
    await fails(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: samAlexDm,
        resourceKind: "connector",
        resourceId: crm.id,
      }),
      404,
    );
    await fails(
      s.victor.request("GET", `/api/v1/member-account-shares/preview?conversationId=${samAlexDm}`),
      404,
    );
    await fails(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: randomUUID(),
        resourceKind: "connector",
        resourceId: crm.id,
      }),
      404,
    );
  });

  it("his own personal key can be allowed; nobody else's", async () => {
    const k = await ok(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: ops,
        resourceKind: "vault_item",
        resourceId: key.id,
      }),
      201,
    );
    expect(k).toMatchObject({ resourceName: "ERP", readersAtGrant: 5 });
    await fails(
      s.sam.request("POST", "/api/v1/member-account-shares", {
        conversationId: ops,
        resourceKind: "vault_item",
        resourceId: key.id,
      }),
      404,
    );
    await ok(s.victor.request("DELETE", `/api/v1/member-account-shares/${k.id}`), 204);
  });

  it("Sam cannot revoke Víctor's share; Víctor revokes it in one call (audited, inactive at once)", async () => {
    await fails(s.sam.request("DELETE", `/api/v1/member-account-shares/${share.id}`), 404);
    expect(await isActive(s.victorId, ops, "connector", connectionId)).toBe(true);
    const res = await s.victor.request("DELETE", `/api/v1/member-account-shares/${share.id}`);
    expect(res.status).toBe(204);
    expect(await isActive(s.victorId, ops, "connector", connectionId)).toBe(false);
    expect((await auditRows(s, s.orgA, ["member_account.share_revoked"])).at(-1)).toMatchObject({
      metadata: { shareId: share.id },
    });
    await fails(s.victor.request("DELETE", `/api/v1/member-account-shares/${share.id}`), 404);
    expect((await ok(s.victor.request("GET", "/api/v1/member-account-shares"))).shares).toEqual([]);
  });

  it("a DM or group DM is named for the viewer by its other members, never left unnamed (WINDOWS #194)", async () => {
    const asSam = await ok(
      s.sam.request("GET", `/api/v1/member-account-shares/preview?conversationId=${samAlexDm}`),
    );
    expect(asSam).toMatchObject({ conversationName: "your private chat with Alex Kim", readers: 2 });
    const asAlex = await ok(
      s.alex.request("GET", `/api/v1/member-account-shares/preview?conversationId=${samAlexDm}`),
    );
    expect(asAlex.conversationName).toBe("your private chat with Sam Lee");
    const group = await ok(
      s.sam.request("POST", "/api/v1/dms", {
        participants: [
          { kind: "user", id: s.alexId },
          { kind: "user", id: s.victorId },
        ],
      }),
    );
    const shared = await ok(
      s.sam.request("POST", "/api/v1/member-account-shares", {
        conversationId: group.id,
        resourceKind: "connector",
        resourceId: samOnly.id,
      }),
      201,
    );
    expect(shared.conversationName).toBe("your group chat with Alex Kim and Víctor Ruiz");
    const listed = (await ok(s.sam.request("GET", "/api/v1/member-account-shares"))).shares;
    expect(listed.find((x: Json) => x.id === shared.id)?.conversationName).toBe(
      "your group chat with Alex Kim and Víctor Ruiz",
    );
    await ok(s.sam.request("DELETE", `/api/v1/member-account-shares/${shared.id}`), 204);
  });

  it("an AI chat shared with the organization reports an unbounded audience", async () => {
    const created = await ok(
      s.victor.request("POST", "/api/v1/ai-chats", {
        clientMessageId: `cm-${randomUUID()}`,
        body: "Hi",
        model: MOCK,
      }),
      201,
    );
    const chatId = created.chat.id as string;
    const before = await ok(
      s.victor.request("GET", `/api/v1/member-account-shares/preview?conversationId=${chatId}`),
    );
    expect(before).toMatchObject({ readers: 1, unbounded: false });
    await ok(
      s.victor.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "org" },
        level: "view",
      }),
      201,
    );
    const after = await ok(
      s.victor.request("GET", `/api/v1/member-account-shares/preview?conversationId=${chatId}`),
    );
    expect(after).toMatchObject({ readers: 5, unbounded: true });
  });

  it("disconnecting revokes the member's shares of that connector", async () => {
    const again = await ok(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: ops,
        resourceKind: "connector",
        resourceId: crm.id,
      }),
      201,
    );
    expect((await s.victor.request("DELETE", `/api/v1/connectors/${crm.id}/connection`)).status).toBe(204);
    expect(await isActive(s.victorId, ops, "connector", connectionId)).toBe(false);
    expect((await auditRows(s, s.orgA, ["connector.disconnected"])).at(-1)).toMatchObject({
      metadata: { serverId: crm.id, sharesRevoked: 1 },
    });
    await fails(s.victor.request("DELETE", `/api/v1/member-account-shares/${again.id}`), 404);
  });
});

describe("organization B (WINDOWS #169)", () => {
  it("every connector and share route has an org-B case, and org B never reaches org A's rows", async () => {
    expect((await connectOAuth(s, s.victor, crm.id)).status).toBe(302);
    connectionId = (await ownAccountRows(crm.id, s.victorId)).rows[0].id;
    const aShare = await ok(
      s.victor.request("POST", "/api/v1/member-account-shares", {
        conversationId: ops,
        resourceKind: "connector",
        resourceId: crm.id,
      }),
      201,
    );
    const core = s.stack.built.core;
    const actor = { organizationId: s.orgA, userId: s.victorId };
    const { waiterId } = await core.db.withTenant(actor, (tx) =>
      ensureAdvancedRequest(core, tx, { ...actor, toolkit: "gmail", connectRequestId: null }),
    );
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const hosted = await core.db.withTenant(actor, (tx) =>
      ensureProviderServer(tx, core, { name: "Gmail", toolkit: "gmail", actorUserId: s.victorId }),
    );
    const snapshot = async () =>
      JSON.stringify([
        (
          await s.su.query(
            "select provider, secret_id, status from app.connection_providers where organization_id=$1",
            [s.orgA],
          )
        ).rows,
        (
          await s.su.query("select * from app.connector_accounts where organization_id = $1 order by id", [
            s.orgA,
          ])
        ).rows,
        (
          await s.su.query("select * from app.member_account_shares where organization_id = $1 order by id", [
            s.orgA,
          ])
        ).rows,
        (
          await s.su.query(
            "select * from app.connector_oauth_clients where organization_id = $1 order by id",
            [s.orgA],
          )
        ).rows,
      ]);
    // An organization-account server of org A (07.14): org B reaches none of its routes either.
    const orgDrive = await registerOrgConnector(s);
    const before = await snapshot();
    const cases: Record<string, () => Promise<void>> = {
      "GET /api/v1/connectors": async () => {
        expect((await ok(s.eve.request("GET", "/api/v1/connectors"))).connectors).toEqual([]);
      },
      "GET /api/v1/connectors/advanced": async () => {
        expect(await ok(s.eve.request("GET", "/api/v1/connectors/advanced"))).toEqual({
          state: "off",
          waitingCount: 0,
          services: [],
        });
      },
      "PUT /api/v1/connectors/advanced/key": async () => {
        await fails(saveComposioKey(s, "rejected-for-organization-b", s.eve), 422, "key_rejected");
      },
      "DELETE /api/v1/connectors/advanced": async () => {
        await ok(s.eve.request("DELETE", "/api/v1/connectors/advanced"), 204);
      },
      "POST /api/v1/connectors/advanced/waiters/:p/cancel": async () => {
        await fails(
          s.eve.request("POST", `/api/v1/connectors/advanced/waiters/${waiterId}/cancel`, {
            requestId: waiterId,
          }),
          404,
        );
      },
      "POST /api/v1/connectors/:p/accounts/:p/probe": async () => {
        await fails(
          s.eve.request("POST", `/api/v1/connectors/${hosted}/accounts/${aShare.resourceId}/probe`),
          404,
        );
      },
      "POST /api/v1/connectors/:p/advanced/sign-in": async () => {
        await fails(
          s.eve.request("POST", `/api/v1/connectors/${hosted}/advanced/sign-in`, {}),
          409,
          "not_allowed",
        );
      },
      "GET /api/v1/connectors/advanced/callback": async () => {
        const flow = await ok(s.victor.request("POST", `/api/v1/connectors/${hosted}/advanced/sign-in`, {}));
        const res = await completeHostedSignIn(s, flow.authorizeUrl, s.eve);
        expect(res.location).toContain("error=session_mismatch");
      },
      "POST /api/v1/connectors/:p/connect": async () => {
        await fails(s.eve.request("POST", `/api/v1/connectors/${crm.id}/connect`), 404);
      },
      "PUT /api/v1/connectors/:p/secret": async () => {
        await fails(s.eve.request("PUT", `/api/v1/connectors/${crm.id}/secret`, { value: "x" }), 404);
      },
      "DELETE /api/v1/connectors/:p/connection": async () => {
        await fails(s.eve.request("DELETE", `/api/v1/connectors/${crm.id}/connection`), 404);
      },
      "POST /api/v1/connectors/:p/probe": async () => {
        await fails(s.eve.request("POST", `/api/v1/connectors/${crm.id}/probe`), 404);
      },
      "GET /api/v1/connectors/:p": async () => {
        await fails(s.eve.request("GET", "/api/v1/connectors/" + crm.id), 404);
      },
      "PUT /api/v1/connectors/:p/notes": async () => {
        await fails(
          s.eve.request("PUT", "/api/v1/connectors/" + crm.id + "/notes", { text: "new", ifVersion: 0 }),
          404,
        );
      },
      "POST /api/v1/connectors/:p/accounts": async () => {
        await fails(
          s.eve.request("POST", "/api/v1/connectors/" + crm.id + "/accounts", { label: "Work" }),
          404,
        );
      },
      "PATCH /api/v1/connectors/:p/accounts/:p": async () => {
        await fails(
          s.eve.request("PATCH", "/api/v1/connectors/" + crm.id + "/accounts/" + aShare.resourceId, {
            isDefault: true,
          }),
          404,
        );
      },
      "POST /api/v1/connectors/:p/accounts/:p/reconnect": async () => {
        await fails(
          s.eve.request(
            "POST",
            "/api/v1/connectors/" + crm.id + "/accounts/" + aShare.resourceId + "/reconnect",
            {},
          ),
          404,
        );
      },
      "DELETE /api/v1/connectors/:p/accounts/:p": async () => {
        await fails(
          s.eve.request("DELETE", "/api/v1/connectors/" + crm.id + "/accounts/" + aShare.resourceId),
          404,
        );
      },
      "DELETE /api/v1/connectors/:p/org-connection": async () => {
        await fails(s.eve.request("DELETE", `/api/v1/connectors/${orgDrive.id}/org-connection`), 404);
      },
      "POST /api/v1/connectors/:p/org-connection/connect": async () => {
        await fails(s.eve.request("POST", `/api/v1/connectors/${orgDrive.id}/org-connection/connect`), 404);
      },
      // 07.14-09: client credentials and the Test sign-in never reach another organization's server.
      "PUT /api/v1/connectors/:p/org-connection/client-credentials": async () => {
        await fails(
          s.eve.request("PUT", `/api/v1/connectors/${orgDrive.id}/org-connection/client-credentials`, {
            clientId: "x",
            clientSecret: "y",
          }),
          404,
        );
      },
      "POST /api/v1/connectors/oauth-test": async () => {
        await fails(
          s.eve.request("POST", "/api/v1/connectors/oauth-test", {
            serverId: orgDrive.id,
            authMode: "org_oauth",
          }),
          404,
        );
      },
      "GET /api/v1/connectors/oauth/callback": async () => {
        // Org A's flow, completed with org B's session: refused and consumed.
        const start = await ok(s.victor.request("POST", `/api/v1/connectors/${crm.id}/connect`));
        const state = new URL(start.authorizeUrl).searchParams.get("state");
        const res = await fetch(`${s.stack.baseUrl}/api/v1/connectors/oauth/callback?state=${state}&code=x`, {
          redirect: "manual",
          headers: { cookie: s.eve.cookieHeader },
        });
        await res.body?.cancel();
        expect(res.headers.get("location")).toContain("error=session_mismatch");
      },
      // 07.40-16: who can use another organization's server is never answered, not even as an empty list.
      "GET /api/v1/connectors/:p/who": async () => {
        await fails(s.eve.request("GET", `/api/v1/connectors/${orgDrive.id}/who`), 404);
        await fails(s.eve.request("GET", `/api/v1/connectors/${crm.id}/who`), 404);
      },
      "POST /api/v1/connectors/oauth/complete": async () => {
        // ADR-0116: org A's installed sign-in, asked by org B with a release: a 404, and the record is untouched.
        const flowId = randomUUID();
        const key = `ocw:conn:oauth:installed:${flowId}`;
        const pending = JSON.stringify({
          status: "pending",
          userId: s.victorId,
          organizationId: s.orgA,
          sessionId: randomUUID(),
          serverId: crm.id,
        });
        await s.stack.built.core.bus.pub.set(key, pending, { expiration: { type: "EX", value: 60 } });
        await fails(
          s.eve.request("POST", "/api/v1/connectors/oauth/complete", {
            flowId,
            release: randomBytes(32).toString("base64url"),
          }),
          404,
        );
        expect(await s.stack.built.core.bus.pub.get(key)).toBe(pending);
        await s.stack.built.core.bus.pub.del(key);
      },
      "GET /api/v1/connectors/oauth/client-metadata.json": async () => {
        // Instance-wide and public; this stack is plain http, so there is none.
        expect((await s.eve.request("GET", "/api/v1/connectors/oauth/client-metadata.json")).status).toBe(
          404,
        );
      },
      // 07.26-14: a member's connector search never lists another organization's catalog. Two characters: the
      // registry step is skipped (`too_short`), so nothing leaves this stack.
      "POST /api/v1/connectors/find": async () => {
        const found = await ok(
          s.eve.request("POST", "/api/v1/connectors/find", { query: String(crm.name).slice(0, 2) }),
        );
        expect(found.result.catalog).toEqual([]);
        expect(found.result.registryState).toBe("too_short");
        expect(JSON.stringify(found)).not.toContain(crm.id);
      },
      "GET /api/v1/member-account-shares": async () => {
        expect((await ok(s.eve.request("GET", "/api/v1/member-account-shares"))).shares).toEqual([]);
      },
      "GET /api/v1/member-account-shares/preview": async () => {
        await fails(s.eve.request("GET", `/api/v1/member-account-shares/preview?conversationId=${ops}`), 404);
      },
      "POST /api/v1/member-account-shares": async () => {
        await fails(
          s.eve.request("POST", "/api/v1/member-account-shares", {
            conversationId: ops,
            resourceKind: "connector",
            resourceId: crm.id,
          }),
          404,
        );
      },
      "DELETE /api/v1/member-account-shares/:p": async () => {
        await fails(s.eve.request("DELETE", `/api/v1/member-account-shares/${aShare.id}`), 404);
      },
    };
    const owned = (k: string) => {
      const path = k.split(" ")[1] ?? "";
      return path.startsWith("/api/v1/connectors") || path.startsWith("/api/v1/member-account-shares");
    };
    const routeKey = (k: string) => k.replace(/:[A-Za-z]+/gu, ":p");
    const registered = [...s.stack.built.authz.routes.keys()].filter(owned).map(routeKey).sort();
    expect(registered).toEqual(Object.keys(cases).sort());
    for (const [k, mode] of s.stack.built.authz.routes) {
      if (!owned(k)) continue;
      expect(mode, k).toBe(
        (k.includes("/oauth/") && !k.endsWith("/oauth/complete")) ||
          k === "GET /api/v1/connectors/advanced/callback"
          ? "public"
          : "user",
      );
    }
    for (const run of Object.values(cases)) await run();
    expect(await snapshot()).toBe(before);
  });
});

describe("a member-account share is only for a member's own account (07.14 PD-09)", () => {
  it("an organization-account server is refused even with a forged member connection; a member-key connector still shares", async () => {
    const servers = [
      [randomUUID(), "Org Drive", "m0a0b0c01", "org_oauth"],
      [randomUUID(), "Org Billing", "m0a0b0c02", "org_client_credentials"],
      [randomUUID(), "Member Keys", "m0a0b0c03", "per_member_secret"],
    ] as const;
    try {
      for (const [id, name, safe, mode] of servers) {
        await s.su.query(
          `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode,
             member_header_name)
           values ($1, $2, $3, $4, 'streamable-http', $5, 'ready', $6, $7)`,
          [
            id,
            s.orgA,
            name,
            safe,
            `https://${safe}.example.test/mcp`,
            mode,
            mode === "per_member_secret" ? "authorization" : null,
          ],
        );
        // The same stray row for every mode: only the server's mode decides whether it is Víctor's account.
        await insertConnectorAccount(s.su, {
          organization_id: s.orgA,
          server_id: id,
          custody: "member",
          owner_user_id: s.victorId,
          method: mode === "per_member_secret" ? "secret" : "oauth",
        });
      }
      const [[drive], [billing], [keys]] = servers;
      const shareOf = (resourceId: string) =>
        s.victor.request("POST", "/api/v1/member-account-shares", {
          conversationId: ops,
          resourceKind: "connector",
          resourceId,
        });
      for (const id of [drive, billing]) {
        await fails(shareOf(id), 404, "not_found");
        expect(await isActive(s.victorId, ops, "connector", id)).toBe(false);
      }
      // A forged share row of the organization's account is never listed as Víctor's.
      await s.su.query(
        `insert into app.member_account_shares (organization_id, user_id, conversation_id, resource_kind, resource_id,
           readers_at_grant)
         values ($1, $2, $3, 'connector', $4, 5)`,
        [s.orgA, s.victorId, ops, drive],
      );
      const connectionId = (await ownAccountRows(keys, s.victorId)).rows[0].id;
      const shared = await ok(shareOf(keys), 201);
      expect(shared).toMatchObject({
        resourceKind: "connector",
        resourceId: connectionId,
        resourceName: "Member Keys",
      });
      const listed = (
        (await ok(s.victor.request("GET", "/api/v1/member-account-shares"))).shares as Json[]
      ).map((x) => x.resourceId);
      expect(listed).toContain(connectionId);
      expect(listed).not.toContain(drive);
      expect(listed).not.toContain(billing);
      await ok(s.victor.request("DELETE", `/api/v1/member-account-shares/${shared.id}`), 204);
    } finally {
      await s.su.query("delete from app.member_account_shares where resource_id = any($1)", [
        servers.map(([id]) => id),
      ]);
      await s.su.query("delete from app.mcp_servers where id = any($1)", [servers.map(([id]) => id)]);
    }
  });
});

describe("a shared account is never a member's to share (07.40 D-04)", () => {
  it("a company, team or named-people account the member can use is refused like the organization's account", async () => {
    const server = await registerOrgConnector(s, { name: "Team Mail" });
    const soporte = (
      await ok(
        s.victor.request("POST", "/api/v1/units", { kind: "department", name: "Soporte", parentId: null }),
      )
    ).id;
    await ok(s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.victorId }));
    const { core } = s.stack.built;
    const tenantOfVictor = { organizationId: s.orgA, userId: s.victorId };
    const store = async (label: string, audience: SharedAccountAudience) =>
      (
        await core.db.withTenant(tenantOfVictor, (tx) =>
          storeSharedAccount(tx, core, {
            serverId: server.id,
            label,
            audience,
            method: "client_credentials",
            bundle: {
              kind: "client_credentials",
              clientId: PRE_REGISTERED_CC,
              clientSecret: "FAKE-SHARED-SECRET",
              tokenEndpoint: `${s.fakeBase}/mcp-oauth/token`,
              issuer: `${s.fakeBase}/mcp-oauth`,
              resource: `${s.fakeBase}/mcp-oauth/mcp`,
              revocationEndpoint: null,
              authMethod: "client_secret_post",
              scopes: [],
            },
            createdBy: s.victorId,
          }),
        )
      ).id;
    const company = await store("info@", { kind: "company" });
    const team = await store("soporte@", { kind: "units", unitIds: [soporte] });
    const people = await store("victor@", { kind: "people", userIds: [s.victorId] });
    // Every one of them is an account Víctor may use…
    const usable = await core.db.withTenant(tenantOfVictor, (tx) =>
      accountCandidates(tx, { serverId: server.id, userId: s.victorId, agentId: null }),
    );
    expect(usable.map((c) => c.accountId).sort()).toEqual([company, team, people].sort());
    // …and none of them, nor the server's id, is his own account to allow in a conversation.
    const shares = async () =>
      ((await ok(s.victor.request("GET", "/api/v1/member-account-shares"))).shares as Json[]).map(
        (x) => x.resourceId,
      );
    const before = await shares();
    for (const resourceId of [company, team, people, server.id]) {
      await fails(
        s.victor.request("POST", "/api/v1/member-account-shares", {
          conversationId: ops,
          resourceKind: "connector",
          resourceId,
        }),
        404,
        "not_found",
      );
      expect(await isActive(s.victorId, ops, "connector", resourceId)).toBe(false);
    }
    expect(await shares()).toEqual(before);
    // A forged share row of the team account is never listed as his.
    await s.su.query(
      `insert into app.member_account_shares (organization_id, user_id, conversation_id, resource_kind, resource_id,
         readers_at_grant)
       values ($1, $2, $3, 'connector', $4, 5)`,
      [s.orgA, s.victorId, ops, team],
    );
    try {
      expect(await shares()).not.toContain(team);
    } finally {
      await s.su.query("delete from app.member_account_shares where resource_id = $1", [team]);
    }
  });
});
