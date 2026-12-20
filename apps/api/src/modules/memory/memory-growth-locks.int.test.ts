import { expect, it } from "vitest";
import { startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

it("allows one writer per base and preserves both concurrent append receipts", async () => {
  const s = await startGrowthWorld();
  try {
    const scopeId = s.ids.anaScope;
    const path = "MEMORY.md";
    const root = await ok(
      s.ana.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, { path, content: "Initial" }),
    );
    const edit = (end: string) =>
      s.ana.request("PUT", `/api/v1/memory/files/${root.id}`, {
        content: "a".repeat(8192) + end,
        expectedVersion: 1,
      });
    const results = await Promise.all([edit("one"), edit("two")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const links = async () =>
      (
        await s.su.query(
          "select root_version from app.memory_spill_links where root_file_id=$1 order by root_version",
          [root.id],
        )
      ).rows.map((r) => r.root_version);
    expect(await links()).toEqual([2]);
    const { core, memory } = s.stack.built;
    const append = (text: string) =>
      core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, (tx) =>
        memory.appendToFile(tx, { kind: "user", userId: s.anaId }, { scopeId, path, text }),
      );
    const saved = await Promise.all([append("b".repeat(500)), append("c".repeat(500))]);
    expect(saved.map((r) => r.version).sort()).toEqual([3, 4]);
    expect(await links()).toEqual([2, 3, 4]);
  } finally {
    await s.stop();
  }
});
