import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { keysBarrier } from "../../testing-keys";
import { workspaceFiles } from "../../testing-mcp-files";
import { savedKey } from "../files";

const setup = workspaceFiles(true);
it("reads bounded UTF-8 from disposable Garage and fails closed on a changed version during the fetch", async () => {
  const { s, core, call, item } = setup();
  const ref = { root: "saved" as const, savedFileId: s.ids.anaSaved };
  const file = await item(ref);
  const request = { op: "read", ref, version: file.version };
  expect(await call(request)).toEqual({
    status: "ok",
    name: "files",
    result: { op: "read", file, text: "Quarterly saved notebook" },
  });
  const pdf = await item({ root: "attachment", attachmentId: s.ids.file });
  expect((await call({ op: "read", ref: pdf.ref, version: pdf.version })).status).not.toBe("ok");
  const note = await item({ root: "memory", fileId: s.ids.anaMemory });
  expect(await call({ op: "read", ref: note.ref, version: note.version })).toMatchObject({
    status: "ok",
    result: { text: "Quarterly private forecast" },
  });
  if (!core.fileRefs) throw Error("Missing file resolver");
  const original = core.fileRefs.readBytes.bind(core.fileRefs);
  const pause = keysBarrier();
  const intercept = vi.spyOn(core.fileRefs, "readBytes").mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    await pause.pause();
    return result;
  });
  const pending = call(request);
  try {
    await Promise.race([
      pause.entered,
      pending.then(() => {
        throw Error("Missing owner fetch");
      }),
    ]);
    await s.su.query("update app.saved_files set version=version+1 where id=$1", [s.ids.anaSaved]);
  } finally {
    pause.release();
    intercept.mockRestore();
  }
  const stale = await pending;
  expect(stale).toEqual({ status: "conflict" });
  expect(JSON.stringify(stale)).not.toContain("Quarterly");
});
it("rejects unsupported, malformed, oversize or protected bytes without reflecting them", async () => {
  const { s, call, item } = setup();
  const ref = { root: "saved" as const, savedFileId: s.ids.anaSaved };
  const storage = s.stack.built.storage;
  if (!storage) throw Error("No storage");
  let version = 20;
  for (const [bytes, mime] of [
    [Buffer.from([0xc3, 0x28]), "text/plain"],
    [Buffer.from([0, 8, 7, 255]), "application/octet-stream"],
    [Buffer.alloc(16385, 65), "text/plain"],
    [Buffer.from("password=synthetic-fixture-value"), "text/plain"],
    [Buffer.from("A synthetic sentence"), "text/html"],
  ] as const) {
    const key = savedKey(s.orgA, s.anaId, s.ids.anaSaved, ++version);
    await storage.put(key, bytes, mime);
    await s.su.query(
      "update app.saved_files set version=$2,size_bytes=$3,object_key=$4,content_type=$5,sha256=$6 where id=$1",
      [s.ids.anaSaved, version, bytes.length, key, mime, createHash("sha256").update(bytes).digest("hex")],
    );
    const file = await item(ref);
    const result = await call({ op: "read", ref, version: file.version });
    expect(["denied", "unavailable"]).toContain(result.status);
    expect(Object.keys(result)).toEqual(["status"]);
  }
});
