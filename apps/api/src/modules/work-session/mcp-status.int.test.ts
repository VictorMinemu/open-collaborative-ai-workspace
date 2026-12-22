import { ExternalMcpScope, WorkSessionDetail } from "@ocw/contracts";
import { expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { fixtureMcp, mcpFixture } from "../../testing-workspace-mcp";
import { CLAUDE_CATALOG } from "../../testing-workzone";

const setup = mcpFixture();
it("keeps the resolved operations on the acting member's detail and clears them on lost generation or capability", async () => {
  const { f, open, device } = setup();
  const { sessionId, generation } = await open();
  const path = `/api/v1/work-sessions/${sessionId}`;
  const status = async (client: typeof f.sam) =>
    WorkSessionDetail.parse((await client.request("GET", path)).body).workspaceMcpStatus;
  const active = await status(f.sam);
  expect(active).toEqual({ status: "available", operations: ExternalMcpScope.options });
  expect(await status(f.victor)).toEqual({ status: "unavailable" });
  expect((await f.eve.request("GET", path)).status).toBe(404);
  const shared = await f.su.query("select payload from app.stream_events where stream_id=$1", [
    `ws:${sessionId}`,
  ]);
  expect(shared.rows.length).toBeGreaterThan(0);
  expect(JSON.stringify(shared.rows)).not.toContain("workspaceMcpStatus");
  expect(JSON.stringify(shared.rows)).not.toContain(generation);
  await f.su.query("update app.work_sessions set mcp_generation=null where id=$1", [sessionId]);
  expect(await status(f.sam)).toEqual({ status: "unavailable" });
  device.capabilities([CLAUDE_CATALOG]);
  try {
    await eventually(async () => (await status(f.sam))?.status === "unsupported");
  } finally {
    device.send({
      type: "capabilities",
      catalogs: [CLAUDE_CATALOG],
      fullAccessOptIn: false,
      workspaceMcp: fixtureMcp,
    });
  }
});
