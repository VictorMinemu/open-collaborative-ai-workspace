import { expect, it } from "vitest";
import { fakeItemsDefinition, startApiConnectorsStack } from "../../testing-api-connectors";
import { CONNECT_CELL_TOKEN, startConnectFixture } from "../../testing-connect";
import {
  accountBundleOf,
  CC_SECRET,
  fails,
  fakeStats,
  ok,
  PRE_REGISTERED,
  PRE_REGISTERED_CC,
} from "../../testing-connectors";
import { stageApiDraft } from "../connectors";
import { postApiDraftCard } from "./api-draft-card";

it.each(["sign_in", "personal_pair", "shared_pair"] as const)(
  "an API card connects with %s and keeps credentials out of chat",
  async (kind) => {
    const s = await startApiConnectorsStack({ env: { OCW_CELL_TOKEN: CONNECT_CELL_TOKEN } });
    try {
      const f = await startConnectFixture({}, s);
      s.fake.setScenario({ no_iss: true });
      const shared = kind === "shared_pair",
        oauth = kind === "sign_in";
      const who = shared ? s.victor : f.ana;
      const userId = shared ? s.victorId : f.anaId;
      const personal = shared
        ? await ok(who.request("POST", "/api/v1/agents/personal", { name: "River" }))
        : null;
      const agentId = personal?.agent.id ?? f.novaId;
      const conversationId = personal?.dmId ?? f.novaDm;
      if (personal) await s.su.query("update app.agents set status='ready' where id=$1", [agentId]);
      const turn = () => f.turnOf(who, conversationId, agentId);
      const ev = await turn();
      const service = "Personal Items";
      const request = await ok(f.connect(ev, { service, ...(shared ? { for: { kind: "company" } } : {}) }));
      const requestId = request.requestId;
      const row = async () =>
        (await s.su.query("select * from app.connect_requests where id=$1", [requestId])).rows[0];
      const core = s.stack.built.core,
        ctx = { organizationId: s.orgA, userId };
      const definition = {
        ...fakeItemsDefinition(s.fakeBase + "/mcp-oauth/mcp", {
          kind: "oauth_company_app",
          flow: oauth ? "authorization_code" : "client_credentials",
          ...(oauth ? { authorizationUrl: s.fakeBase + "/mcp-oauth/authorize" } : {}),
          tokenUrl: s.fakeBase + "/mcp-oauth/token",
          scopes: ["records:read"],
        }),
        name: service,
      };
      const draft = await stageApiDraft(core, ctx, {
        eventId: ev.eventId,
        agentId,
        conversationId,
        connectRequestId: requestId,
        source: { kind: "openapi", host: "fake-mcp" },
        outsideContent: true,
        definition,
      });
      await core.db.withTenant(ctx, (tx) =>
        postApiDraftCard(tx, core, { requestId, draftId: draft.draftId }),
      );
      const posted = await row();
      const card = async () => (await ok(f.readCard(who, posted.card_message_id))).connect;
      expect(await card()).toMatchObject({
        widget: oauth ? "sign_in" : "secret",
        api: { host: "fake-mcp", permissions: [{ name: "records:read" }] },
      });
      if (oauth) {
        const flows = (await f.flowRecords()).length;
        // Nothing starts until the person says the address is right (ADR-0194).
        await fails(f.tap(who, requestId, posted.action_hash), 400, "confirm_first");
        expect((await row()).server_id).toBeNull();
        const tap = who.request("POST", `/api/v1/connect/${requestId}/sign-in`, {
          actionHash: posted.action_hash,
          confirmed: true,
        });
        await fails(tap, 409, "company_app_missing");
        const stopped = await row();
        expect(stopped).toMatchObject({ state: "failed", server_id: expect.any(String), account_id: null });
        expect((await card()).state).toBe("failed");
        expect(await f.flowRecords()).toHaveLength(flows);
        await ok(
          s.victor.request("PATCH", "/api/v1/mcp-servers/" + stopped.server_id, {
            oauthClient: { issuer: s.fakeBase, clientId: PRE_REGISTERED },
          }),
        );
        const url = await f.signInViaCard(who, posted.card_message_id);
        expect((await f.finishSignIn(who, url)).status).toBe(302);
        expect((await row()).server_id).toBe(stopped.server_id);
      } else {
        const save = (value: string, confirmed: object = { confirmed: true }) =>
          who.request("POST", "/api/v1/connect/" + requestId + "/secret", {
            actionHash: posted.action_hash,
            value,
            ...confirmed,
          });
        await fails(save(PRE_REGISTERED_CC + ":" + CC_SECRET, {}), 400, "confirm_first");
        await fails(save("missing"), 409, "key_rejected");
        expect((await fakeStats(s)).tokenRequests.client_credentials).toBe(0);
        await fails(save(PRE_REGISTERED_CC + ":bad"), 409, "key_rejected");
        expect(await row()).toMatchObject({ state: "failed", account_id: null, server_id: null });
        await ok(save(PRE_REGISTERED_CC + ":" + CC_SECRET));
      }
      const done = await row();
      expect(done).toMatchObject({
        state: "done",
        outcome: "connected",
        account_id: expect.any(String),
        server_id: expect.any(String),
      });
      const account = (
        await s.su.query("select * from app.connector_accounts where id=$1", [done.account_id])
      ).rows[0];
      expect(account.custody).toBe(shared ? "org" : "member");
      expect(account.api_version_id).toBeTruthy();
      const credential = await accountBundleOf(s, account);
      expect(credential?.tokenEndpoint).toBe(s.fakeBase + "/mcp-oauth/token");
      const servers = (await s.su.query("select id,safe_name from app.mcp_servers where name=$1", [service]))
        .rows;
      expect(servers).toHaveLength(1);
      const connector = servers[0].safe_name;
      await ok(
        who.request("PATCH", "/api/v1/agents/" + agentId + "/capabilities", {
          tools: [{ sourceKind: "mcp", sourceId: done.server_id, tool: connector + "__list_items" }],
        }),
      );
      const call = async () =>
        f.cell("/connectors/call", {
          eventId: (await turn()).eventId,
          agentId,
          connector,
          tool: "list_items",
          arguments: {},
        });
      s.fakeRest.configure({ auth: { kind: "bearer", tokens: s.fake.issuedTokens().access } });
      const result = await ok(call());
      expect(result.content).toContain("items");
      if (oauth) {
        s.fakeRest.configure({ auth: { kind: "bearer", tokens: [] } });
        await fails(call(), 409, "needs_reconnect");
        expect((await fakeStats(s)).tokenRequests.refresh_token).toBe(1);
        const again = await turn();
        expect(await ok(f.connect(again, { service }))).toMatchObject({ card: "sign_in" });
        const reconnect = (await f.requests()).find((r) => r.turn_event_id === again.eventId);
        if (!reconnect) throw Error("missing reconnect card");
        expect(reconnect.candidate.apiReconnect.accountId).toBe(done.account_id);
        const retry = await f.signInViaCard(who, reconnect.card_message_id);
        expect((await f.finishSignIn(who, retry)).status).toBe(302);
        const completion = (await f.requests()).find((r) => r.id === reconnect.id);
        expect(completion).toMatchObject({ state: "done", account_id: done.account_id });
        const renewed = (
          await s.su.query(
            "select id, status, api_version_id, authorization_id from app.connector_accounts where server_id=$1",
            [done.server_id],
          )
        ).rows;
        expect(renewed).toEqual([
          {
            id: done.account_id,
            status: "connected",
            api_version_id: account.api_version_id,
            authorization_id: expect.any(String),
          },
        ]);
        expect(renewed[0].authorization_id).not.toBe(account.authorization_id);
        s.fakeRest.configure({ auth: { kind: "bearer", tokens: s.fake.issuedTokens().access } });
        expect((await ok(call())).content).toContain("items");
      }
      const surfaces = JSON.stringify([
        result,
        s.logs,
        (await s.su.query("select metadata from app.audit_events")).rows,
        await f.cardsIn(conversationId),
        await f.requests(),
      ]);
      for (const key of [CC_SECRET, ...s.fake.issuedTokens().access, ...s.fake.issuedTokens().refresh])
        expect(surfaces.includes(key)).toBe(false);
    } finally {
      await s.stop();
    }
  },
  60000,
);
