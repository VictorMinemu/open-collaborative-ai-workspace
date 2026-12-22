import { expect, it } from "vitest";
import {
  completeHostedSignIn,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../../testing-advanced";
import { assertNoGlobalFetch, fails, ok } from "../../../testing-connectors";
import { ensureProviderServer } from "./servers";

it("only admins can enable connections and a member can sign in with the provider", async () => {
  const s = await startAdvancedStack();
  try {
    await fails(saveComposioKey(s, FAKE_COMPOSIO_KEY, s.sam), 403);
    await fails(saveComposioKey(s, "rejected-key"), 422, "key_rejected");
    expect(
      (await s.su.query("select id from app.secrets where kind='connection_provider_key'")).rowCount,
    ).toBe(0);
    expect(await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY))).toEqual({ state: "on" });
    const core = s.stack.built.core;
    const id = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
    );
    const link = await ok(s.sam.request("POST", `/api/v1/connectors/${id}/advanced/sign-in`, {}));
    const res = await completeHostedSignIn(s, link.authorizeUrl, s.sam);
    expect(res.location).toContain("connected=");
    const { rows } = await s.su.query("select * from app.connector_accounts where server_id=$1", [id]);
    expect(rows).toMatchObject([
      {
        owner_user_id: s.samId,
        custody: "member",
        method: "provider",
        secret_id: null,
        audience_kind: "owner",
      },
    ]);
    expect(rows[0].provider_external_id).toBeTruthy();
    expect(
      (await s.su.query("select * from app.mcp_server_tools where server_id=$1", [id])).rows.length,
    ).toBeGreaterThan(0);
    assertNoGlobalFetch(s);
  } finally {
    await s.stop();
  }
});
