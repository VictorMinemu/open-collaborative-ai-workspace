import { expect, it } from "vitest";
import { connectOAuth, ok, registerConnector } from "../../testing-connectors";
import { useRecovery } from "../../testing-recovery";

const f = useRecovery();
it("requires the original account and fresh permission even for a direct resume, never replays a write", async () => {
  const { s, user, id, serverId, resume, connect, lookup, connectionId } = await f.block({ count: 3 });
  const state = async () =>
    (
      await s.su.query(
        "select status,consecutive_failures,(select count(*)::int from app.automation_runs where automation_id=$1) as runs from app.automations where id=$1",
        [id],
      )
    ).rows[0];
  expect((await resume()).status).toBe(409);
  const other = await registerConnector(s, { name: "Other connector" });
  expect((await connectOAuth(s, user, other.id)).status).toBe(302);
  expect((await resume()).status).toBe(409);
  await connect();
  expect((await ok(lookup())).action).toEqual({ kind: "resume" });
  expect(await state()).toEqual({ status: "needs_attention", consecutive_failures: 3, runs: 3 });
  await s.su.query("update app.mcp_servers set org_enabled=false where id=$1", [serverId]);
  expect((await resume()).status).toBe(409);
  await s.su.query("update app.mcp_servers set org_enabled=true where id=$1", [serverId]);
  expect((await resume()).status).toBe(200);
  expect(await state()).toEqual({ status: "active", consecutive_failures: 0, runs: 3 });
  const rows = (
    await s.su.query("select connection_id,repaired_at from app.background_failures where automation_id=$1", [
      id,
    ])
  ).rows;
  expect(rows.some((r) => r.connection_id === connectionId && r.repaired_at)).toBe(true);
});
