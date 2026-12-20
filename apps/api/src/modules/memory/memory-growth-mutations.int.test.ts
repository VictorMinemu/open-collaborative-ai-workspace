import { expect, it } from "vitest";
import { startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

it("routes rename, restore and append through the same cap and rejects unapproved or unsafe destinations", async () => {
  const s = await startGrowthWorld();
  try {
    const scopeId = s.ids.anaScope;
    const create = (path: string, content: string) =>
      s.ana.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, { path, content });
    const original = "é".repeat(4200);
    const saved = await ok(create("notes/MEMORY.md", original));
    const file = `/api/v1/memory/files/${saved.id}`;
    const renamed = await ok(
      s.ana.request("POST", `${file}/rename`, { path: "Memory.md", expectedVersion: 1 }),
    );
    expect(renamed.bytes).toBeLessThanOrEqual(7936);
    const restored = await ok(s.ana.request("POST", `${file}/restore`, { version: 1, expectedVersion: 2 }));
    expect(restored.bytes).toBeLessThanOrEqual(7936);
    expect((await create("PROFILE.md", original)).status).toBe(422);
    const { core, memory } = s.stack.built;
    await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
      const write = (content: string) =>
        memory.writeFile(
          tx,
          { kind: "user", userId: s.anaId },
          { op: "update", fileId: saved.id, expectedVersion: 3, content },
        );
      await expect(write("x".repeat(262145))).rejects.toMatchObject({ code: "memory_file_too_large" });
      await expect(
        write(`${"a".repeat(7920)}\n-----BEGIN PRIVATE KEY-----\n${"a".repeat(400)}`),
      ).rejects.toMatchObject({ code: "secret_detected" });
      await expect(
        memory.writeFile(
          tx,
          { kind: "approved", agentId: null, onBehalfOfUserId: s.anaId, approvalRequestId: s.nova },
          { op: "update", fileId: saved.id, expectedVersion: 3, content: original },
        ),
      ).rejects.toMatchObject({ code: "memory_version_conflict" });
      await expect(
        memory.appendToFile(
          tx,
          { kind: "agent", agentId: s.nova, onBehalfOfUserId: s.anaId },
          { scopeId, path: "PROFILE.md", text: "test" },
        ),
      ).rejects.toThrow();
    });
    expect((await ok(s.ana.request("GET", file))).version).toBe(3);
    // Inject a failure on the second write. The outer transaction deliberately catches it.
    await s.su.query(`create function app.refuse_second_growth_file() returns trigger language plpgsql as $$
     begin if new.path like 'topics/%' then raise exception 'blocked'; end if; return new; end $$;
     create trigger refuse_second_growth_file before insert on app.memory_files for each row execute function app.refuse_second_growth_file()`);
    await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
      await expect(
        memory.writeFile(
          tx,
          { kind: "user", userId: s.anaId },
          { op: "update", fileId: saved.id, expectedVersion: 3, content: original },
        ),
      ).rejects.toThrow();
      expect(
        (await memory.readFile(tx, { kind: "user", userId: s.anaId }, { fileId: saved.id })).version,
      ).toBe(3);
    });
    expect(
      (
        await s.su.query("select count(*)::int as n from app.memory_spill_links where root_file_id=$1", [
          saved.id,
        ])
      ).rows[0].n,
    ).toBe(2);
  } finally {
    await s.stop();
  }
});
