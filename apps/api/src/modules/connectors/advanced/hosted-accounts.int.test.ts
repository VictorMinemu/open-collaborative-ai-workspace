import { expect, it, vi } from "vitest";
import {
  completeHostedSignIn,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../../testing-advanced";
import { fails, ok } from "../../../testing-connectors";
import { connectionProviderFor } from "../providers/registry";
import { ensureProviderServer } from "./servers";

it("records a failed initial inventory and re-probes with the admin's eligible account without reauthorization", async () => {
  const s = await startAdvancedStack();
  try {
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const core = s.stack.built.core;
    const serverId = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
    );
    const provider = connectionProviderFor(core);
    if (!provider) throw Error("missing provider");
    const start = (as: typeof s.sam) =>
      ok(as.request("POST", `/api/v1/connectors/${serverId}/advanced/sign-in`, {}));
    const probe = () => s.victor.request("POST", `/api/v1/connectors/${serverId}/probe`);
    const realEndpoint = provider.mcpEndpoint.bind(provider);
    const endpoint = vi.spyOn(provider, "mcpEndpoint");
    // Down for the whole sign-in: a listing that fails once is asked again (ADR-0166).
    endpoint.mockRejectedValue(new Error("temporary"));
    const sam = await start(s.sam);
    expect((await completeHostedSignIn(s, sam.authorizeUrl)).location).toContain("connected=");
    const status = async () =>
      (await s.su.query("select status from app.mcp_servers where id=$1", [serverId])).rows[0].status;
    expect(await status()).toBe("error");
    const asked = endpoint.mock.calls.length;
    await fails(probe(), 409, "not_connected");
    expect(endpoint).toHaveBeenCalledTimes(asked);
    endpoint.mockImplementation(realEndpoint);
    endpoint.mockImplementationOnce(async (...args) => {
      const target = await realEndpoint(...args);
      s.fakeComposio.control({ mode: "down" });
      return target;
    });
    const victor = await start(s.victor);
    await completeHostedSignIn(s, victor.authorizeUrl, s.victor);
    s.fakeComposio.control({ mode: "ok" });
    expect(await status()).toBe("error");
    expect(
      (
        await s.su.query(
          "select * from app.audit_events where action='mcp.server.probed' and resource_id=$1 and metadata->>'ok'='false'",
          [serverId],
        )
      ).rowCount,
    ).toBe(4);
    await fails(s.sam.request("POST", `/api/v1/connectors/${serverId}/probe`), 403);
    const listing = async () => (await ok(s.sam.request("GET", "/api/v1/connectors"))).hostedAccounts[0];
    const personal = await listing();
    expect(personal.retryProbe).toBe(true);
    const byId = `/api/v1/connectors/${serverId}/accounts/${personal.id}/probe`;
    await fails(s.victor.request("POST", byId), 404);
    const rule = await ok(
      s.victor.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: s.samId,
        permission: "connector.connect",
        effect: "deny",
      }),
    );
    expect((await listing()).retryProbe).toBeUndefined();
    await fails(s.sam.request("POST", byId), 403);
    await ok(s.victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
    s.fakeComposio.control({ mode: "down" });
    await fails(s.sam.request("POST", byId), 502, "connector_unavailable");
    expect((await listing()).retryProbe).toBe(true);
    s.fakeComposio.control({ mode: "ok" });
    await ok(s.sam.request("POST", byId), 204);
    expect(endpoint.mock.calls.at(-1)?.[1].accountId).toBe(personal.id);
    expect((await listing()).retryProbe).toBeUndefined();
    await fails(s.sam.request("POST", byId), 404);
    const account = (
      await s.su.query("select id from app.connector_accounts where server_id=$1 and owner_user_id=$2", [
        serverId,
        s.victorId,
      ])
    ).rows[0];
    await ok(probe());
    expect(await status()).toBe("ready");
    expect(endpoint.mock.calls.at(-1)?.[1].accountId).toBe(account.id);
    expect(
      (await s.su.query("select * from app.mcp_server_tools where server_id=$1", [serverId])).rowCount,
    ).toBeGreaterThan(0);
    expect(
      (
        await s.su.query(
          "select metadata from app.audit_events where action='connector.probed' and resource_id=$1 and user_id=$2",
          [serverId, s.victorId],
        )
      ).rows[0].metadata,
    ).toMatchObject({ accountId: account.id, audience: "owner", surface: "settings_probe" });
  } finally {
    vi.restoreAllMocks();
    await s.stop();
  }
});

it("audits local removal separately from a successful, failed or unavailable provider revocation", async () => {
  const s = await startAdvancedStack();
  try {
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const core = s.stack.built.core;
    const serverId = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
    );
    for (const outcome of ["revoked", "failed", "unavailable"]) {
      s.fakeComposio.control({ mode: "ok" });
      const link = await ok(s.sam.request("POST", `/api/v1/connectors/${serverId}/advanced/sign-in`, {}));
      await completeHostedSignIn(s, link.authorizeUrl);
      const accountId = (
        await s.su.query("select id from app.connector_accounts where server_id=$1", [serverId])
      ).rows[0].id;
      if (outcome === "failed") s.fakeComposio.control({ mode: "down" });
      if (outcome === "unavailable") await ok(s.victor.request("DELETE", "/api/v1/connectors/advanced"), 204);
      await ok(s.sam.request("DELETE", `/api/v1/connector-accounts/${accountId}`));
      const audit = async (action: string) =>
        (
          await s.su.query(
            "select result, metadata from app.audit_events where action=$1 and resource_id=$2",
            [action, accountId],
          )
        ).rows;
      expect(await audit("connector.account_disconnected")).toEqual([
        { result: "success", metadata: { serverId, accountId, method: "provider" } },
      ]);
      expect(await audit("connector.provider_revocation")).toEqual([
        { result: outcome === "revoked" ? "success" : "error", metadata: { serverId, accountId, outcome } },
      ]);
      expect(
        (await s.su.query("select id from app.connector_accounts where server_id=$1", [serverId])).rowCount,
      ).toBe(0);
    }
  } finally {
    await s.stop();
  }
});

it("lists only the owner's hosted accounts and allows individual withdrawal after access is denied", async () => {
  const s = await startAdvancedStack();
  try {
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const core = s.stack.built.core;
    const serverId = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
    );
    for (const label of ["Personal", "Studio"]) {
      const link = await ok(
        s.sam.request("POST", `/api/v1/connectors/${serverId}/advanced/sign-in`, { label }),
      );
      expect((await completeHostedSignIn(s, link.authorizeUrl)).location).toContain("connected=");
    }
    const list = () => ok(s.sam.request("GET", "/api/v1/connectors"));
    const { rows } = await s.su.query(
      "select id,label from app.connector_accounts where server_id=$1 order by label",
      [serverId],
    );
    expect(rows).toHaveLength(2);
    const expected = rows.map(({ id, label }) => ({
      id,
      label,
      serverId,
      name: "Gmail",
      status: "connected",
    }));
    const connected = await list();
    expect(connected.hostedAccounts).toEqual(expected);
    expect(connected.connectors).toEqual([]);
    expect((await ok(s.victor.request("GET", "/api/v1/connectors"))).hostedAccounts).toEqual([]);
    const path = (id: string) => `/api/v1/connectors/${serverId}/accounts/${id}`;
    await fails(s.alex.request("DELETE", path(rows[0].id)), 404);
    await ok(
      s.victor.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: s.samId,
        permission: "connector.connect",
        effect: "deny",
      }),
    );
    await ok(s.victor.request("DELETE", "/api/v1/connectors/advanced"), 204);
    expect(await list()).toMatchObject({ canConnect: false, hostedAccounts: expected });
    await ok(s.sam.request("DELETE", path(rows[1].id)));
    expect((await list()).hostedAccounts).toEqual([expected[0]]);
    await ok(s.sam.request("DELETE", path(rows[0].id)));
    expect((await list()).hostedAccounts).toEqual([]);
  } finally {
    await s.stop();
  }
});
