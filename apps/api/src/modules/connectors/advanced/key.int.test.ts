import { expect, it } from "vitest";
import { FAKE_COMPOSIO_KEY, saveComposioKey, startAdvancedStack } from "../../../testing-advanced";
import { fails, ok } from "../../../testing-connectors";

it("requires an admin, rejects invalid replacements and keeps provider settings per tenant", async () => {
  const s = await startAdvancedStack();
  const path = "/api/v1/connectors/advanced";
  try {
    await fails(s.sam.request("GET", path), 403);
    await fails(s.sam.request("DELETE", path), 403);
    expect((await ok(s.victor.request("GET", path))).state).toBe("off");
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    expect((await ok(s.eve.request("GET", path))).state).toBe("off");
    const saved = async () =>
      (await s.su.query("select secret_id from app.connection_providers where organization_id=$1", [s.orgA]))
        .rows[0]?.secret_id;
    const id = await saved();
    expect(id).toBeTruthy();
    await fails(saveComposioKey(s, "rejected-replacement"), 422, "key_rejected");
    expect(await saved()).toBe(id);
    const other = "second-advanced-test-key";
    s.fakeComposio.control({ validKeys: [other] });
    await ok(saveComposioKey(s, other));
    expect(await saved()).toBe(id);
    const before = s.fakeComposio.state().hits;
    await ok(s.victor.request("DELETE", path), 204);
    expect(s.fakeComposio.state().hits).toEqual(before);
    expect(await saved()).toBeUndefined();
    expect((await s.su.query("select id from app.secrets where id=$1", [id])).rowCount).toBe(0);
    expect((await ok(s.victor.request("GET", path))).state).toBe("off");
  } finally {
    await s.stop();
  }
});
