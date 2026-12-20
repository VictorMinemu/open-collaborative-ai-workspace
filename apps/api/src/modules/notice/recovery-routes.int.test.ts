import { expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { useRecovery } from "../../testing-recovery";

const f = useRecovery();
it("checks the manager and the exact owner again at click time, including a role change", async () => {
  const { s, lookup, noticeId, serverId, detail } = await f.block({ shared: true });
  expect(await ok(lookup())).toMatchObject({
    integration: "Shared calendar",
    action: { kind: "manage_connection", serverId },
  });
  for (const who of [s.sam, s.alex, s.eve])
    expect((await who.request("GET", `/api/v1/notices/${noticeId}/recovery`)).status).toBe(404);
  await s.su.query("update app.org_members set role='standard' where organization_id=$1 and user_id=$2", [
    s.orgA,
    s.victorId,
  ]);
  expect((await lookup()).status).toBe(404);
  expect(await ok(s.victor.request("GET", detail))).toMatchObject({ link: null, recovery: null });
});
