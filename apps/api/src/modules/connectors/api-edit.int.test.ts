import { randomUUID } from "node:crypto";
import type { ApiConnectorDefinition } from "@ocw/contracts";
import { connectRequests, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  type ApiConnectorsStack,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { CONNECT_CELL_TOKEN, type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { ok } from "../../testing-connectors";
import { type SharedAccountAudience, storeSharedAccount } from "./account-store";
import { apiEditAccounts, apiEditPreviewOf, loadApiDraft, stageApiDraft } from "./api-drafts";
import { apiEditHash, saveApiConnectorEdit } from "./api-edit";
import {
  latestApiVersion,
  mayEditApiConnector,
  moveAccountsToVersion,
  pinnedApiToolOf,
} from "./api-versions";
import { storeConnection } from "./credentials";

let s: ApiConnectorsStack;
let f: ConnectFixture;
let team: string;
let d: ApiConnectorDefinition;
beforeAll(async () => {
  s = await startApiConnectorsStack({ env: { OCW_CELL_TOKEN: CONNECT_CELL_TOKEN } });
  f = await startConnectFixture({}, s);
  d = fakeItemsDefinition(s.fakeRestBase);
  const unit = async (kind: string, name: string, parentId: string | null) =>
    (await ok(s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  team = await unit("team", "Support", await unit("department", "Ops", null));
  await s.su.query("update app.org_members set role='lead' where user_id=$1", [s.samId]);
  await ok(s.victor.request("POST", `/api/v1/units/${team}/members`, { userId: s.samId, role: "lead" }));
  await f.registerService("Edit CRM");
});
// Keep the per-owner daily staging quota independent across test cases.
afterEach(async () => {
  await s.su.query("delete from app.api_connector_drafts where owner_user_id=$1", [f.anaId]);
});
afterAll(async () => s?.stop());
const ctx = (userId: string) => ({ organizationId: s.orgA, userId });
const seed = (owner = f.anaId) => seedApiConnector(s, { owner, definition: d });
function run<T>(userId: string, fn: (tx: Tx) => Promise<T>) {
  return s.stack.built.core.db.withTenant(ctx(userId), fn);
}
const editor = (serverId: string, userId: string, organizationId = s.orgA) =>
  s.stack.built.core.db.withTenant({ organizationId, userId }, (tx) =>
    mayEditApiConnector(tx, { userId, serverId }, s.stack.built.core),
  );
const bundle = () => ({ kind: "secret" as const, value: randomUUID(), serverUrl: s.fakeRestBase });
const shared = (serverId: string, audience: SharedAccountAudience) =>
  run(s.victorId, (tx) =>
    storeSharedAccount(tx, s.stack.built.core, {
      serverId,
      audience,
      createdBy: s.victorId,
      label: "Team " + audience.kind,
      method: "secret",
      bundle: bundle(),
    }),
  );
const personal = (serverId: string, userId: string) =>
  run(userId, (tx) => storeConnection(tx, s.stack.built.core, { serverId, userId, bundle: bundle() }));
const next = () => ({
  ...d,
  tools: [...d.tools, { ...d.tools[1]!, name: "delete_item", method: "DELETE" as const, readOnly: false }],
});
const input = (serverId: string) => ({
  eventId: randomUUID(),
  conversationId: f.novaDm,
  agentId: f.novaId,
  connectRequestId: null,
  source: { kind: "docs" as const, host: "docs.example" },
  outsideContent: true,
  definition: next(),
  serverId,
});
it("limits editing to the creator, administrators and leads covering every audience", async () => {
  const { server } = await seed();
  expect(await editor(server.id, f.anaId)).toBe(true);
  expect(await editor(server.id, s.victorId)).toBe(true);
  expect(await editor(server.id, f.benId)).toBe(false);
  expect(await editor(server.id, s.eveId, s.orgB)).toBe(false);
});
it("refuses a unit lead when even one private or company account is present", async () => {
  const { server, accountId } = await seed();
  await shared(server.id, { kind: "units", unitIds: [team] });
  expect(await editor(server.id, s.samId)).toBe(false);
  await s.su.query("delete from app.connector_accounts where id=$1", [accountId]);
  expect(await editor(server.id, s.samId)).toBe(true);
  expect(await editor(server.id, f.benId)).toBe(false);
  await shared(server.id, { kind: "company" });
  expect(await editor(server.id, s.samId)).toBe(false);
});
it("rejects a change of auth kind", async () => {
  const { publish } = await seed();
  await expect(publish({ ...d, auth: { kind: "basic" } })).rejects.toMatchObject({
    code: "api_definition_refused",
    details: { codes: ["auth_changed"] },
  });
});
it("moves only selected accounts and refuses accounts of another server", async () => {
  const { server, accountId, publish } = await seed();
  const other = await seed();
  const original = await personal(server.id, f.benId);
  const fresh = await publish(next());
  const move = (id: string) =>
    run(f.anaId, (tx) =>
      moveAccountsToVersion(
        tx,
        { serverId: server.id, versionId: fresh.id, accountIds: [id] },
        s.stack.built.core,
      ),
    );
  await expect(move(other.accountId)).rejects.toMatchObject({
    cause: { code: "23503", constraint: "connector_accounts_api_version_fk" },
  });
  await move(accountId);
  expect(
    await run(f.anaId, (tx) => pinnedApiToolOf(tx, { accountId, toolName: "delete_item" })),
  ).toMatchObject({ versionId: fresh.id });
  expect(
    await run(f.benId, (tx) => pinnedApiToolOf(tx, { accountId: original.id, toolName: "delete_item" })),
  ).toBeNull();
});
it("an OAuth edit cannot reuse existing credentials with another flow, endpoint or scope", async () => {
  const auth = {
    kind: "oauth_company_app" as const,
    flow: "authorization_code" as const,
    authorizationUrl: s.fakeRestBase + "/authorize",
    tokenUrl: s.fakeRestBase + "/token",
    scopes: ["read"],
  };
  const { publish, server } = await seedApiConnector(s, { owner: f.anaId, definition: { ...d, auth } });
  for (const change of [
    { scopes: ["read", "write"] },
    { flow: "client_credentials" as const },
    { tokenUrl: s.fakeRestBase + "/different-token" },
    { authorizationUrl: s.fakeRestBase + "/different-auth" },
  ])
    await expect(publish({ ...d, auth: { ...auth, ...change } })).rejects.toMatchObject({
      code: "api_definition_refused",
      details: { codes: ["auth_changed"] },
    });
  const relocated = { ...d, auth, baseUrl: new URL("/another-resource", d.baseUrl).href };
  await expect(
    stageApiDraft(s.stack.built.core, ctx(f.anaId), { ...input(server.id), definition: relocated }),
  ).rejects.toMatchObject({ code: "api_definition_refused", details: { codes: ["auth_changed"] } });
  await expect(publish(relocated)).rejects.toMatchObject({
    code: "api_definition_refused",
    details: { codes: ["auth_changed"] },
  });
  expect((await publish({ ...d, auth, name: "Other title" })).seq).toBe(2);
});
it("refuses editing for a non-editor without staging a row", async () => {
  const { server } = await seed();
  const value = input(server.id);
  await expect(stageApiDraft(s.stack.built.core, ctx(f.benId), value)).rejects.toMatchObject({
    code: "not_editor",
  });
  expect(
    (await s.su.query("select id from app.api_connector_drafts where event_id=$1", [value.eventId])).rowCount,
  ).toBe(0);
});
it("refuses another origin when staging an edit", async () => {
  const { server } = await seed();
  await expect(
    stageApiDraft(s.stack.built.core, ctx(f.anaId), {
      ...input(server.id),
      definition: { ...d, baseUrl: "https://other.example.com" },
    }),
  ).rejects.toMatchObject({ code: "api_definition_refused", details: { codes: ["host_changed"] } });
});
it.each(["baseUrl", "fixedQuery", "fixedHeaders", "auth"] as const)(
  "marks every retained action changed when editing %s",
  async (field) => {
    const { server } = await seed();
    const definition = next();
    definition.tools = definition.tools.filter((t) => t.name !== "echo_auth");
    if (field === "baseUrl") definition.baseUrl = `${d.baseUrl}/next/`;
    if (field === "fixedQuery") definition.fixedQuery = [{ name: "region", value: "north" }];
    if (field === "fixedHeaders") definition.fixedHeaders = [{ name: "X-Region", value: "north" }];
    if (field === "auth") definition.auth = { kind: "api_key_header", header: "X-Service-Key" };
    const { preview } = await stageApiDraft(s.stack.built.core, ctx(f.anaId), {
      ...input(server.id),
      definition,
    });
    expect(preview.changes).toEqual({
      added: ["delete_item"],
      removed: ["echo_auth"],
      changed: ["list_items", "get_item", "create_item"],
      // Saved keys follow the connection: the card says when they go somewhere else, or in another way.
      ...(field === "baseUrl" ? { addressesBefore: ["fake-rest/rest"] } : {}),
      ...(field === "auth" ? { keyMoves: true } : {}),
    });
    expect(preview.actions[1]?.path).toBe(
      { baseUrl: "/rest/next/v1/items/{id}", fixedQuery: "/rest/v1/items/{id}?region=north" }[
        field as string
      ] ?? "/rest/v1/items/{id}",
    );
    expect(preview.actions[1]?.headers).toEqual(field === "fixedHeaders" ? ["X-Region: north"] : undefined);
  },
);
it("says where a saved key goes now, from the version its own account is on", async () => {
  const { server, publish } = await seed();
  const moved = { ...d, baseUrl: `${d.baseUrl}/moved` };
  // Published without moving anybody's account: theirs is still on the first address.
  await publish(moved);
  const { preview } = await stageApiDraft(s.stack.built.core, ctx(f.anaId), {
    ...input(server.id),
    definition: { ...moved, fixedQuery: [{ name: "region", value: "north" }] },
  });
  expect(preview.changes?.addressesBefore).toEqual(["fake-rest/rest"]);
});
it("shows named changes, private account count and only manageable shared accounts", async () => {
  const { server, version } = await seed();
  const group = await shared(server.id, { kind: "units", unitIds: [team] });
  const value = input(server.id);
  const staged = await stageApiDraft(s.stack.built.core, ctx(f.anaId), value);
  expect(staged.preview).toMatchObject({
    changes: { added: ["delete_item"], removed: [], changed: [] },
    accounts: { own: 1, managed: [] },
  });
  const draft = await run(f.anaId, (tx) => loadApiDraft(tx, staged.draftId));
  expect(draft?.baseVersionId).toBe(version.id);
  expect(
    await run(f.anaId, (tx) => apiEditPreviewOf(tx, draft!, { editorUserId: f.anaId }, s.stack.built.core)),
  ).toEqual(staged.preview);
  expect(await run(s.victorId, (tx) => apiEditAccounts(tx, server.id, s.stack.built.core))).toMatchObject({
    own: [],
    managed: [{ accountId: group.id, label: group.label, audienceLabel: "Support" }],
  });
});

it("creates one linked edit request for parallel staging retries", async () => {
  const { server } = await seed();
  const event = await f.turnOf(f.ana, f.novaDm, f.novaId);
  await f.connect(event, { service: "Edit CRM", for: { kind: "me" } });
  const requestId = (await f.requests()).find((r) => r.turn_event_id === event.eventId)?.id;
  if (!requestId) throw new Error("Missing request");
  let calls = 0;
  const target = {
    ...input(server.id),
    eventId: event.eventId as string,
    createRequest: async (tx: Tx) => {
      calls++;
      await tx.update(connectRequests).set({ serverId: server.id }).where(eq(connectRequests.id, requestId));
      return requestId as string;
    },
  };
  const stage = () => stageApiDraft(s.stack.built.core, ctx(f.anaId), target);
  const [a, b] = await Promise.all([stage(), stage()]);
  expect(a.draftId).toBe(b.draftId);
  expect(calls).toBe(1);
  expect((await run(f.anaId, (tx) => loadApiDraft(tx, a.draftId)))?.connectRequestId).toBe(requestId);
});
async function pending(replace?: {
  seeded: Awaited<ReturnType<typeof seed>>;
  definition: ApiConnectorDefinition;
}) {
  const seeded = replace?.seeded ?? (await seed());
  const { server, accountId } = seeded;
  const event = await f.turnOf(f.ana, f.novaDm, f.novaId);
  await f.connect(event, { service: "Edit CRM", for: { kind: "me" } });
  const row = (await f.requests()).find((r) => r.turn_event_id === event.eventId);
  if (!row) throw new Error("Missing edit request");
  const requestId: string = row.id;
  const target = {
    ...input(server.id),
    eventId: event.eventId as string,
    connectRequestId: requestId,
    definition: replace?.definition ?? next(),
  };
  const { draftId } = await stageApiDraft(s.stack.built.core, ctx(f.anaId), target);
  const draft = await run(f.anaId, (tx) => loadApiDraft(tx, draftId));
  const change = { kind: "update", draftId, draftSha256: draft!.draftSha256, accountIds: [accountId] };
  const actionHash = apiEditHash({ ...change, requestId, serverId: server.id });
  await run(f.anaId, (tx) =>
    tx
      .update(connectRequests)
      .set({
        serverId: server.id,
        widget: "confirm",
        state: "idle",
        change,
        actionHash,
        wayIn: null,
        candidate: { apiDraftId: draftId, draftSha256: draft!.draftSha256 },
      })
      .where(eq(connectRequests.id, requestId)),
  );
  const save = (complete = true, hash = actionHash) =>
    saveApiConnectorEdit(s.stack.built.core, ctx(f.anaId), {
      requestId,
      actionHash: hash,
      complete: async (tx, id, ids) => {
        expect(id).toBe(server.id);
        expect(ids).toEqual([accountId]);
        if (complete)
          await tx
            .update(connectRequests)
            .set({ state: "done", outcome: "updated" })
            .where(eq(connectRequests.id, requestId));
        return complete;
      },
    });
  const act = (decision: "confirm" | "cancel", who = f.ana, hash = actionHash) =>
    who.request("POST", `/api/v1/connect/${requestId}/${decision}`, { actionHash: hash });
  const card = async () => (await ok(f.readCard(f.ana, row.card_message_id))).connect;
  return { ...seeded, draftId, save, actionHash, act, card };
}
it("the edit confirm route rejects other viewers and stale hashes, applies once and shows a receipt", async () => {
  const { act, card } = await pending();
  expect((await act("confirm", f.ben)).status).toBe(404);
  expect((await act("confirm", f.ana, "a".repeat(64))).status).toBe(409);
  expect(await card()).toMatchObject({ widget: "confirm", state: "idle", change: "update" });
  await ok(act("confirm"));
  expect(await card()).toMatchObject({ widget: "receipt", outcome: "updated", state: "done", undo: null });
  expect((await act("confirm")).status).toBe(409);
});
it("the edit cancel route closes the draft without publishing or moving a pin", async () => {
  const { act, card, draftId, server, version } = await pending();
  await ok(act("cancel"));
  expect(await card()).toMatchObject({ widget: "confirm", state: "cancelled" });
  expect((await run(f.anaId, (tx) => loadApiDraft(tx, draftId)))?.state).toBe("superseded");
  expect((await run(f.anaId, (tx) => latestApiVersion(tx, server.id)))?.id).toBe(version.id);
  expect((await act("confirm")).status).toBe(409);
});
it("the edit confirm route marks a conflicting card failed without changing its account", async () => {
  const { act, card, publish, accountId, version } = await pending();
  await publish({ ...d, name: "Different" });
  const res = await act("confirm");
  expect(res).toMatchObject({ status: 409, body: { error: { code: "edit_conflict" } } });
  expect(await card()).toMatchObject({
    widget: "confirm",
    state: "failed",
    error: { code: "edit_conflict" },
  });
  expect(
    await run(f.anaId, (tx) => pinnedApiToolOf(tx, { accountId, toolName: "list_items" })),
  ).toMatchObject({ versionId: version.id });
});
it("rejects a historical definition without moving accounts away from the published catalog", async () => {
  const seeded = await seed();
  const { server, accountId } = seeded;
  const edit = await pending({ seeded, definition: next() });
  await ok(edit.act("confirm"));
  const latest = () => run(f.anaId, (tx) => latestApiVersion(tx, server.id));
  const published = await latest();
  expect(published?.seq).toBe(2);
  const restore = await pending({ seeded, definition: d });
  expect(await restore.act("confirm")).toMatchObject({
    status: 409,
    body: { error: { code: "edit_conflict" } },
  });
  expect(await restore.card()).toMatchObject({
    widget: "confirm",
    state: "failed",
    error: { code: "edit_conflict" },
  });
  expect((await latest())?.id).toBe(published!.id);
  expect(
    await run(f.anaId, (tx) => pinnedApiToolOf(tx, { accountId, toolName: "delete_item" })),
  ).toMatchObject({ versionId: published!.id });
  expect(
    (
      await s.su.query("select name from app.mcp_server_tools where server_id=$1 and name='delete_item'", [
        server.id,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await s.su.query(
        "select id from app.audit_events where resource_id=$1 and action='connector.api_edited'",
        [server.id],
      )
    ).rowCount,
  ).toBe(1);
});
it("moves exactly the confirmed pin and leaves other owners on their prior versions", async () => {
  const { save, server, accountId, version, draftId } = await pending();
  const other = await personal(server.id, f.benId);
  const saved = await save();
  expect(saved.versionId).not.toBe(version.id);
  const audit = await s.su.query(
    "select metadata from app.audit_events where resource_id=$1 and action='connector.api_edited'",
    [server.id],
  );
  expect(audit.rows).toEqual([
    {
      metadata: {
        serverId: server.id,
        fromVersionId: version.id,
        toVersionId: saved.versionId,
        moved: 1,
        added: 1,
        removed: 0,
        changed: 0,
      },
    },
  ]);
  expect(await run(f.anaId, (tx) => latestApiVersion(tx, server.id))).toMatchObject({
    outsideContent: true,
    source: { kind: "docs", host: "docs.example" },
  });
  expect(
    await run(f.anaId, (tx) => pinnedApiToolOf(tx, { accountId, toolName: "delete_item" })),
  ).toMatchObject({ versionId: saved.versionId });
  expect(
    await run(f.benId, (tx) => pinnedApiToolOf(tx, { accountId: other.id, toolName: "list_items" })),
  ).toMatchObject({ versionId: version.id });
  expect((await run(f.anaId, (tx) => loadApiDraft(tx, draftId)))?.state).toBe("saved");
  await expect(save()).rejects.toMatchObject({ statusCode: 409 });
});
it("rejects a changed set of managed accounts without publishing", async () => {
  const { save, server, version } = await pending();
  await run(f.anaId, (tx) =>
    storeConnection(tx, s.stack.built.core, {
      serverId: server.id,
      userId: f.anaId,
      bundle: bundle(),
      account: { mode: "new", label: "New account" },
    }),
  );
  await expect(save()).rejects.toMatchObject({ code: "edit_conflict" });
  expect((await run(f.anaId, (tx) => latestApiVersion(tx, server.id)))?.id).toBe(version.id);
});
it("a fresh permissions check rejects publication after losing edit rights", async () => {
  const { save, server, version, draftId } = await pending();
  await s.su.query("update app.mcp_servers set created_by=$1 where id=$2", [s.victorId, server.id]);
  await expect(save()).rejects.toMatchObject({ statusCode: 403, code: "not_editor" });
  expect((await run(f.anaId, (tx) => latestApiVersion(tx, server.id)))?.id).toBe(version.id);
  expect((await run(f.anaId, (tx) => loadApiDraft(tx, draftId)))?.state).toBe("staged");
});
it("the sorted move list is order-independent but changing one ID changes the hash", () => {
  const change = {
    requestId: randomUUID(),
    serverId: randomUUID(),
    draftId: randomUUID(),
    draftSha256: "a".repeat(64),
  };
  const a = randomUUID(),
    b = randomUUID();
  const hash = apiEditHash({ ...change, accountIds: [a, b] });
  expect(apiEditHash({ ...change, accountIds: [b, a] })).toBe(hash);
  expect(apiEditHash({ ...change, accountIds: [a] })).not.toBe(hash);
});
it("rejects a superseded edit before moving accounts", async () => {
  const { save, publish, version, accountId } = await pending();
  await publish({ ...d, name: "New title" });
  await expect(save()).rejects.toMatchObject({ code: "edit_conflict" });
  expect(
    await run(f.anaId, (tx) => pinnedApiToolOf(tx, { accountId, toolName: "list_items" })),
  ).toMatchObject({ versionId: version.id });
});
it("rolls back the version and draft if a card cannot complete or a hash changed", async () => {
  const { save, server, version, draftId } = await pending();
  await expect(save(true, "a".repeat(64))).rejects.toMatchObject({ statusCode: 409 });
  await expect(save(false)).rejects.toMatchObject({ statusCode: 409 });
  expect((await run(f.anaId, (tx) => latestApiVersion(tx, server.id)))?.id).toBe(version.id);
  expect((await run(f.anaId, (tx) => loadApiDraft(tx, draftId)))?.state).toBe("staged");
});
