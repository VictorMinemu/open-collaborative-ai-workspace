import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workspaceFiles } from "../../testing-mcp-files";

const setup = workspaceFiles();
it("projects typed IDs and current versions without folders, storage addressing or hidden names", async () => {
  const { s, call, item, targets } = setup();
  const saved = { root: "saved" as const, savedFileId: s.ids.anaSaved };
  const upload = { root: "attachment" as const, attachmentId: s.ids.file };
  const memory = { root: "memory" as const, fileId: s.ids.anaMemory };
  for (const ref of [saved, upload, memory]) {
    const file = await item(ref);
    const query = { op: "inspect", ref, version: file.version };
    expect(file).toEqual({
      ref,
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
      label: expect.any(String),
      bytes: expect.any(Number),
    });
    expect(await call(query)).toEqual({ status: "ok", name: "files", result: { op: "inspect", file } });
    expect(await call({ ...query, version: "0".repeat(64) })).toEqual({ status: "conflict" });
    expect(await call(query, [])).toEqual({ status: "denied" });
    expect(await call(query, targets, s.leoId, s.orgB)).toEqual({ status: "denied" });
  }
  expect(
    await call({ op: "inspect", ref: upload, version: "0".repeat(64) }, [
      { kind: "attachment", id: s.ids.file },
    ]),
  ).toEqual({ status: "denied" });
  expect(await call({ op: "list", source: "saved" })).toMatchObject({
    status: "ok",
    result: { items: [{ ref: saved }], cursor: null },
  });
  expect(await call({ op: "list", source: "saved" }, [])).toMatchObject({
    status: "ok",
    result: { items: [], cursor: null },
  });
  expect(await call({ op: "list", source: "memory", scopeId: s.ids.miaScope })).toEqual({ status: "denied" });
  for (const ref of [
    { root: "sandbox", agentId: randomUUID(), path: "report" },
    { ...saved, storage: "private" },
    { root: "saved", savedFileId: "unknown" },
  ])
    expect(await call({ op: "read", ref, version: "0".repeat(64) })).toEqual({ status: "invalid" });
  const file = await item(upload);
  await s.su.query("delete from app.conversation_members where member_id=$1 and conversation_id=$2", [
    s.anaId,
    s.conv.ventas,
  ]);
  expect(await call({ op: "inspect", ref: upload, version: file.version })).toEqual({ status: "denied" });
  expect(await call({ op: "list", source: "attachment", conversationId: s.conv.ventas })).toEqual({
    status: "denied",
  });
});
