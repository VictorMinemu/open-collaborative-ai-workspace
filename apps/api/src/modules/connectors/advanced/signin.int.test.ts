import { expect, it } from "vitest";
import {
  completeHostedSignIn,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../../testing-advanced";
import { authorize, callback, ok } from "../../../testing-connectors";
import { ensureProviderServer } from "./servers";

it("binds a single-use return to the member, project and account", async () => {
  const s = await startAdvancedStack();
  try {
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const core = s.stack.built.core;
    const id = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
    );
    async function start(decision = "allow") {
      const link = await ok(s.sam.request("POST", `/api/v1/connectors/${id}/advanced/sign-in`, {}));
      const url = new URL(link.authorizeUrl);
      url.searchParams.set("decision", decision);
      return authorize(s, url.href);
    }
    const url = await start();
    expect((await callback(s, url, s.victor)).location).toContain("session_mismatch");
    expect((await callback(s, url, s.sam)).location).toContain("flow_expired");
    const other = new URL(await start());
    other.searchParams.set("connected_account_id", "another");
    expect((await callback(s, other.href, s.sam)).location).toContain("error=");
    expect((await callback(s, await start("deny"), s.sam)).location).toContain("access_denied");
    expect(
      (await s.su.query("select id from app.connector_accounts where server_id=$1", [id])).rowCount,
    ).toBe(0);
    const named = async () =>
      completeHostedSignIn(
        s,
        (await ok(s.sam.request("POST", `/api/v1/connectors/${id}/advanced/sign-in`, { label: "Work" })))
          .authorizeUrl,
      );
    expect((await named()).location).toContain("connected=");
    expect((await named()).location).toContain("account_label_taken");
    expect(
      (await s.su.query("select id from app.connector_accounts where server_id=$1", [id])).rowCount,
    ).toBe(1);
  } finally {
    await s.stop();
  }
});
for (const stage of ["link", "status"])
  it(`marks an invalid project key at hosted ${stage}`, async () => {
    const s = await startAdvancedStack();
    try {
      await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
      const core = s.stack.built.core;
      const id = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
        ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
      );
      const start = () => s.sam.request("POST", `/api/v1/connectors/${id}/advanced/sign-in`, {});
      const auth = stage === "status" ? new URL((await ok(start())).authorizeUrl) : null;
      auth?.searchParams.set("decision", "allow");
      const url = auth ? await authorize(s, auth.href) : null;
      s.fakeComposio.control({ mode: "invalid_key" });
      if (url) await callback(s, url, s.sam);
      else expect((await start()).status).toBe(503);
      expect((await s.su.query("select status from app.connection_providers")).rows[0]?.status).toBe(
        "needs_key",
      );
    } finally {
      await s.stop();
    }
  }, 60000);
