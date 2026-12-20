import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PortableManifest } from "@ocw/contracts";
import { expect, it } from "vitest";
import { builtParts, exportMemory, exportPersona, exportSkill, queueExport } from "../../testing-exports";
import { makeNote, replaceNote, sharingFixture } from "../../testing-sharing";
import { startTaskFor } from "../../testing-tasks";
import { ExportPart, partDigest, readPart } from "./part-store";
import { buildExport } from "./worker";

const get = sharingFixture();
it("resolves the owner from a real worker claim and builds one complete portable copy under duplicate delivery", async () => {
  const f = get(),
    { core, storage, memory } = f.stack.built;
  if (!storage) throw new Error("No private storage");
  const { agentId, dmId } = await exportPersona(f);
  const { add } = await exportMemory(f, agentId);
  const note = await makeNote(f.sam);
  await add("Notes.md", "Thursday lunch at noon.");
  await exportSkill(f);
  const goal = "Keep this hidden from the archive.";
  const { taskId } = await startTaskFor(f, { who: f.sam, conversationId: dmId, agentId, handle: null, goal });
  const { job, ticket, inspect } = await queueExport(f, ["memory", "files", "tasks", "skills"]);
  expect(job.included).toBe(4);
  await expect(buildExport(core, { storage, memory }, { ...ticket, ownerId: f.alexId })).rejects.toThrow();
  for (const wrong of [
    { organizationId: f.orgB },
    { generationId: randomUUID() },
    { exportId: randomUUID() },
  ]) {
    expect(await buildExport(core, { storage, memory }, { ...ticket, ...wrong })).toBe(false);
  }
  expect((await inspect()).status).toBe("queued");
  const answers = await Promise.all([
    buildExport(core, { storage, memory }, ticket),
    buildExport(core, { storage, memory }, ticket),
  ]);
  expect(answers.sort()).toEqual([false, true]);
  const result = await inspect();
  if (result.status !== "ready") throw new Error(`Build returned ${result.status}`);
  const parts = await builtParts(f, job.id);
  expect(parts).toHaveLength(1);
  const zip = await readPart(storage, ExportPart.parse(parts[0]), AbortSignal.timeout(30000));
  expect(zip.length).toBe(result.bytes);
  expect(partDigest(zip)).toBe(result.sha256);
  const reader = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      `
import sys,io,json,zipfile,hashlib
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    assert z.testzip() is None
    m=json.loads(z.read('manifest.json'))
    assert set(z.namelist())=={'manifest.json'}|{e['path'] for e in m['entries']}
    for e in m['entries']:
        body=z.read(e['path'])
        assert len(body)==e['bytes'] and hashlib.sha256(body).hexdigest()==e['sha256']
    print(json.dumps(m))
 `,
    ],
    { input: zip, encoding: "utf8", timeout: 15000 },
  );
  expect(reader.status).toBe(0);
  const manifest = PortableManifest.parse(JSON.parse(reader.stdout));
  expect(manifest.cutoff).toEqual(result.cutoff);
  expect(manifest.excluded).toEqual(result.excluded);
  expect(manifest.entries.map((e) => e.category)).toEqual(["files", "memory", "skills", "tasks"]);
  for (const marker of [f.samId, f.orgA, agentId, dmId, taskId, note.id, note.name, goal])
    expect(zip.includes(marker)).toBe(false);
  await replaceNote(f.sam, note.id, 1, "Changed this after publication.");
  expect((await inspect()).status).toBe("changed");
  expect(await buildExport(core, { storage, memory }, ticket)).toBe(false);
});
it("rejects a stale selection through the real registered queue", async () => {
  const f = get(),
    { core } = f.stack.built;
  const before = await makeNote(f.sam, "Updated before the build.txt");
  const { inspect, job } = await queueExport(f, ["files"], [{ category: "files", id: before.id }]);
  await replaceNote(f.sam, before.id, 1, "New material.");
  await core.jobs.drain("personal_export.build");
  expect((await inspect()).status).toBe("changed");
  expect(await builtParts(f, job.id)).toEqual([]);
});
