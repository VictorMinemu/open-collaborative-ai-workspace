import { randomUUID } from "node:crypto";
import {
  API_CONNECTOR_LIMITS,
  API_DRAFT_LIMITS,
  ApiConnectorDefinition,
  canonicalJson,
} from "@ocw/contracts";
import { apiConnectorDrafts } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { EgressRefusedError, egressFor } from "../../lib/egress";
import {
  type ApiConnectorsStack,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { CONNECT_CELL_TOKEN, startConnectFixture } from "../../testing-connect";
import { apiPreviewOf, closeApiDraft, loadApiDraft, stageApiDraft } from "./api-drafts";

let s: ApiConnectorsStack;
beforeAll(async () => {
  s = await startApiConnectorsStack({ env: { OCW_CELL_TOKEN: CONNECT_CELL_TOKEN } });
});
afterAll(async () => s?.stop());
function draft() {
  return {
    eventId: randomUUID(),
    agentId: null,
    conversationId: randomUUID(),
    connectRequestId: null,
    definition: fakeItemsDefinition(s.fakeRestBase),
    source: { kind: "docs" as const, host: "docs.example.com" },
    outsideContent: true,
  };
}
const actor = (userId: string | null = s.samId, organizationId = s.orgA) => ({ organizationId, userId });
const stage = (input = draft(), userId = s.samId) =>
  stageApiDraft(s.stack.built.core, { organizationId: s.orgA, userId }, input);
const read = (id: string, userId: string | null = s.samId, org = s.orgA) =>
  s.stack.built.core.db.withTenant(actor(userId, org), (tx) => loadApiDraft(tx, id));
const counts = async () =>
  (
    await s.su.query(
      "select (select count(*) from app.api_connector_drafts) drafts,(select count(*) from app.audit_events) audits",
    )
  ).rows;

it("refuses invalid definitions with paths and codes only", async () => {
  const input = draft(),
    before = await counts();
  input.definition.tools = [];
  await expect(stage(input)).rejects.toMatchObject({
    statusCode: 422,
    code: "api_definition_invalid",
    details: { issues: [{ path: "tools", code: expect.any(String) }] },
  });
  expect(await counts()).toEqual(before);
});
it("uses the PostgreSQL jsonb byte boundary for both drafts and publications", async () => {
  const value = draft(),
    { definition } = value;
  const postgresBytes = async () =>
    Number(
      (await s.su.query("select octet_length($1::jsonb::text) as bytes", [JSON.stringify(definition)]))
        .rows[0].bytes,
    );
  const first = definition.tools[0]!;
  definition.tools = Array.from({ length: API_CONNECTOR_LIMITS.tools }, (_, i) => ({
    ...first,
    name: `list_${i}`,
    description: 'List items: café, "☕". ',
    inputSchema: { ...first.inputSchema, description: "What to list. ".repeat(20) },
  }));
  definition.tools[0]!.inputSchema = {
    ...first.inputSchema,
    properties: { scale: { type: "number", minimum: -2.54e-9, maximum: 1.2e28, enum: [1e-7, 5e-324, 1e22] } },
  };
  const limit = API_CONNECTOR_LIMITS.definitionBytes;
  let remaining = limit - (await postgresBytes());
  for (const t of definition.tools) {
    const count = Math.min(remaining, 900);
    t.description += "List items. ".repeat(75).slice(0, count);
    remaining -= count;
  }
  expect(remaining).toBe(0);
  const last = definition.tools.at(-1)!;
  last.description += ".";
  expect(await postgresBytes()).toBe(limit + 1);
  expect(ApiConnectorDefinition.safeParse(definition).success).toBe(true);
  const publish = () => seedApiConnector(s, { owner: s.victorId, definition });
  const error = {
    statusCode: 422,
    code: "api_definition_invalid",
    details: { issues: [{ path: "", code: "too_large" }] },
  };
  const before = await counts();
  await expect(stage(value)).rejects.toMatchObject(error);
  await expect(publish()).rejects.toMatchObject(error);
  expect(await counts()).toEqual(before);
  last.description = last.description.slice(0, -1);
  expect(await postgresBytes()).toBe(limit);
  await expect(stage(value)).resolves.toMatchObject({ status: "staged" });
  await expect(publish()).resolves.toMatchObject({ version: { seq: 1 } });
});
it("does not persist or echo inline credentials", async () => {
  const input = draft(),
    before = await counts();
  input.definition.tools[0]!.description = "token: xyz";
  await expect(stage(input)).rejects.toMatchObject({
    statusCode: 422,
    code: "api_definition_refused",
    details: { codes: ["secret"] },
  });
  expect(await counts()).toEqual(before);
});
it("blocks public HTTP, IP literals, localhost and platform hosts before DNS", async () => {
  const { core } = s.stack.built;
  const resolve = vi.spyOn(egressFor(core.env), "resolve");
  const before = await counts();
  try {
    for (const baseUrl of ["http://items.example", "https://127.0.0.1", "https://localhost", "https://api"]) {
      const input = draft();
      input.definition.baseUrl = baseUrl;
      await expect(stage(input)).rejects.toMatchObject({ statusCode: 422, code: "api_definition_refused" });
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
  } finally {
    resolve.mockRestore();
  }
});
it("rejects private DNS before opening a tenant transaction", async () => {
  const { core } = s.stack.built;
  const resolve = vi
    .spyOn(egressFor(core.env), "resolve")
    .mockRejectedValueOnce(new EgressRefusedError("private_address", "items.example"));
  const tx = vi.spyOn(core.db, "withTenant");
  const before = await counts();
  try {
    const input = draft();
    input.definition.baseUrl = "https://items.example";
    await expect(stage(input)).rejects.toMatchObject({
      statusCode: 422,
      code: "api_definition_refused",
      details: { codes: ["host_private_dns"] },
    });
    expect(tx).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
  } finally {
    resolve.mockRestore();
    tx.mockRestore();
  }
});
it.each(["tokenUrl", "authorizationUrl"])(
  "rejects a private DNS answer for OAuth %s before staging",
  async (field) => {
    const { core } = s.stack.built;
    const resolver = egressFor(core.env);
    const lookup = resolver.resolve.bind(resolver);
    const resolve = vi.spyOn(resolver, "resolve").mockImplementation((host, policy) => {
      if (host === "fake-rest") return lookup(host, policy);
      return Promise.reject(new EgressRefusedError("private_address", host));
    });
    const before = await counts();
    try {
      const value = draft();
      value.definition.auth = {
        kind: "oauth_company_app",
        flow: "authorization_code",
        scopes: [],
        authorizationUrl: s.fakeRestBase + "/allow",
        tokenUrl: s.fakeRestBase + "/token",
        [field]: "https://issuer.example.com/sign-in",
      };
      await expect(stage(value)).rejects.toMatchObject({
        code: "api_definition_refused",
        details: { codes: ["host_private_dns"] },
      });
      expect(await counts()).toEqual(before);
    } finally {
      resolve.mockRestore();
    }
  },
);
it("shows a long address whole", () => {
  const { definition } = draft();
  definition.baseUrl += `/${"path/".repeat(106)}`;
  const preview = apiPreviewOf(definition, { service: definition.name, outsideContent: false, warnings: [] });
  expect(preview.actions[1]?.path).toBe(`${new URL(definition.baseUrl).pathname}v1/items/{id}`);
});
it("stages one canonical definition for 14 days and computes a preview from the saved payload", async () => {
  const input = draft();
  const result = await stage(input);
  expect(result.status).toBe("staged");
  expect(result.preview).toMatchObject({
    host: "fake-rest",
    auth: "header_key",
    outsideContent: true,
    sourceHost: input.source.host,
    warnings: [],
    actions: expect.arrayContaining([
      { title: "create_item", changesData: true, path: "/rest/v1/items", method: "POST" },
      { title: "list_items", changesData: false, path: "/rest/v1/items", method: "GET" },
    ]),
  });
  const row = await read(result.draftId);
  expect(row).toMatchObject({
    payload: input.definition,
    draftSha256: sha256Hex(canonicalJson(input.definition)),
    outsideContent: true,
    source: input.source,
    scan: [],
    preview: result.preview,
  });
  expect(Date.parse(row!.expiresAt) - Date.parse(row!.createdAt)).toBe(14 * 86400000);
});
it("serializes concurrent staging, deduplicates retries and limits each turn", async () => {
  const input = draft();
  const [a, b] = await Promise.all([stage(input), stage(input)]);
  expect(a.draftId).toBe(b.draftId);
  expect([a.status, b.status].sort()).toEqual(["same_draft", "staged"]);
  // A draft may be corrected, up to the limit of the turn.
  for (let i = 1; i < API_DRAFT_LIMITS.stagedPerTurn; i++) {
    input.definition.name = `Corrected items ${i}`;
    await expect(stage(input)).resolves.toMatchObject({ status: "staged" });
  }
  input.definition.name = "Other items";
  await expect(stage(input)).rejects.toMatchObject({ code: "api_draft_turn_limit" });
});
it("prevents another member, admin or user-less session reading a draft", async () => {
  const { draftId } = await stage();
  for (const id of [s.alexId, s.victorId, null]) expect(await read(draftId, id)).toBeNull();
  expect(await read(draftId)).toMatchObject({ ownerUserId: s.samId });
});
it("does not expose the draft to another organization or permit changes there", async () => {
  const { draftId } = await stage();
  expect(await read(draftId, s.eveId, s.orgB)).toBeNull();
  const updated = await s.stack.built.core.db.withTenant(actor(s.eveId, s.orgB), (tx) =>
    tx
      .update(apiConnectorDrafts)
      .set({ state: "saved" })
      .where(eq(apiConnectorDrafts.id, draftId))
      .returning(),
  );
  expect(updated).toEqual([]);
});
it("only the owner can close the draft and the first decision wins", async () => {
  const { draftId } = await stage();
  const close = () => s.stack.built.core.db.withTenant(actor(), (tx) => closeApiDraft(tx, draftId, "saved"));
  await close();
  await expect(close()).rejects.toMatchObject({ statusCode: 409 });
  expect(await read(draftId)).toMatchObject({ state: "saved", decidedAt: expect.any(String) });
});
it("removes expired drafts for this owner alone", async () => {
  const mine = await stage(),
    other = await stage(draft(), s.victorId);
  await s.su.query(
    "update app.api_connector_drafts set expires_at=now()-interval '1 hour' where id in ($1,$2)",
    [mine.draftId, other.draftId],
  );
  await stage();
  expect(
    (
      await s.su.query("select id from app.api_connector_drafts where id in ($1,$2)", [
        mine.draftId,
        other.draftId,
      ])
    ).rows,
  ).toEqual([{ id: other.draftId }]);
});
it("links a private draft to an existing connect request from its owner's turn", async () => {
  const f = await startConnectFixture({}, s);
  await f.registerService("Freshdesk");
  const turn = await f.turnOf(f.ana, f.novaDm, f.novaId);
  await f.connect(turn, { service: "Freshdesk", for: { kind: "me" } });
  const [request] = await f.requests();
  if (!request) throw new Error("Missing connector request");
  const result = await stageApiDraft(
    s.stack.built.core,
    { organizationId: s.orgA, userId: f.anaId },
    {
      ...draft(),
      agentId: f.novaId,
      conversationId: f.novaDm,
      connectRequestId: request.id,
      eventId: turn.eventId,
    },
  );
  expect(await read(result.draftId, f.anaId)).toMatchObject({
    connectRequestId: request.id,
    eventId: turn.eventId,
    agentId: f.novaId,
  });
  expect(await read(result.draftId, f.benId)).toBeNull();
  expect(await read(result.draftId, s.victorId)).toBeNull();
});
it("allows the daily limit of drafts per owner then refuses the next", async () => {
  for (let i = 0; i < API_DRAFT_LIMITS.perDay; i++)
    expect((await stage(draft(), s.alexId)).status).toBe("staged");
  await expect(stage(draft(), s.alexId)).rejects.toMatchObject({ code: "api_draft_daily_limit" });
});
