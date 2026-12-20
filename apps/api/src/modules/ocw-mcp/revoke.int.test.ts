import { expect, it } from "vitest";
import { identityAccess, setMcpAccess } from "../../testing-external-mcp";
import { fixtureAuthorization } from "../../testing-mcp-client";
import { linkFixture } from "../../testing-mcp-links";
import { verifyMcpBearer } from "./oauth-verify";

const setup = linkFixture();
it("only the owner can revoke, even with the issuer offline, and re-consent never restores the old cutoff", async () => {
  const { f, server, prepare, consent, read, revoke } = setup();
  const early = await fixtureAuthorization(server);
  const fact = await verifyMcpBearer(f.stack.built.core, early.access_token);
  if (!fact) throw Error("Missing synthetic identity");
  const route = () =>
    f.stack.built.core.db.lookups.mcpLink(fact.issuer, fact.resource, fact.subjectKey, fact.clientId);
  expect((await consent(await prepare())).status).toBe(200);
  const first = (await read()).grants[0]!;
  expect(await route()).toEqual({ linkId: first.id, organizationId: f.orgA, userId: f.samId });
  for (const viewer of [f.victor, f.marta]) expect((await revoke(first.id, viewer)).status).toBe(404);
  server.controls.offline = true;
  expect((await revoke(first.id)).status).toBe(200);
  expect(await route()).toBeNull();
  expect((await read()).grants).toHaveLength(0);
  server.controls.offline = false;
  expect((await consent(await prepare())).status).toBe(200);
  const current = (await read()).grants[0]!;
  expect(current.id).not.toBe(first.id);
  expect(Date.parse(current.issuedAt)).toBeGreaterThanOrEqual(fact.issuedAt * 1000);
  expect(
    (await setMcpAccess(f, { ...identityAccess(), expectedRevision: 1, enabled: false, scopes: [] })).status,
  ).toBe(200);
  expect(await route()).toBeNull();
  expect((await read()).grants).toHaveLength(0);
  const rows = await f.su.query("select count(*)::int n from app.mcp_user_consents where revoked_at is null");
  expect(rows.rows[0].n).toBe(0);
});
