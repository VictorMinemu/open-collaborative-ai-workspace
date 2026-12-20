import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FOLDER_LIMITS, FolderCallResult } from "@ocw/contracts";
import { expect, it } from "vitest";
import { callFixture } from "./call-fixture.js";
import { sha256 } from "./native.js";

const target = { kind: "root" as const };
it("returns exact UTF-8 and its digest only under the individual live right", async () => {
  const t = await callFixture(["read"]);
  try {
    const { folderId, run } = t;
    const path = "note.txt";
    const call = { op: "read" as const, folderId, path };
    const text = "è".repeat(32768);
    await writeFile(join(t.root, path), text);
    expect(await run(call)).toEqual({ kind: "read", path, text, sha256: sha256(text) });

    expect(await run({ op: "list", folderId, target })).toMatchObject({ kind: "refused" });
    expect(await run({ op: "search", folderId, target, query: "è" })).toMatchObject({ kind: "refused" });
    for (const extra of [
      { agentId: randomUUID() },
      { organizationId: randomUUID() },
      { deviceId: randomUUID() },
    ])
      expect(await run(call, "read", extra)).toMatchObject({ kind: "refused" });
    await writeFile(join(t.root, path), text + "!");
    expect(await run(call)).toMatchObject({ kind: "refused", code: "limit" });
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});
it("binds a list continuation to one source, target, revision, agent and directory state", async () => {
  const t = await callFixture(["list"]);
  try {
    const { folderId, run } = t;
    await mkdir(join(t.root, "other"));
    for (let i = 0; i < 104; i++) await writeFile(join(t.root, "item" + i), "text");
    await writeFile(join(t.root, ".env"), "red");
    const req = { op: "list" as const, folderId, target };
    const result = FolderCallResult.parse(await run(req));
    expect(result).toMatchObject({ kind: "list", limited: true, continuation: expect.any(String) });
    if (result.kind !== "list") throw Error();
    expect(result.entries).toHaveLength(100);
    expect(JSON.stringify(result)).not.toContain(".env");
    const next = { ...req, continuation: result.continuation };
    expect(await run({ ...next, continuation: randomUUID() })).toMatchObject({ kind: "refused" });
    const second = await run(next);
    expect(second).toMatchObject({ kind: "list", limited: false });
    if (second && "kind" in second && second.kind === "list") expect(second.entries).toHaveLength(5);
    await writeFile(join(t.root, "added.txt"), "later");
    expect(await run(next)).toMatchObject({ kind: "refused" });
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});
it("searches literally, screens the entire file before a snippet and reports node and result ceilings", async () => {
  const t = await callFixture(["search"]);
  try {
    const { folderId, run } = t;
    await mkdir(join(t.root, "notes"));
    await writeFile(join(t.root, "notes", "ok.txt"), "é".repeat(248) + "[.*] literal");
    await writeFile(
      join(t.root, "notes", "private.txt"),
      "[.*] " + "no ".repeat(1500) + "Bearer " + "a".repeat(60),
    );
    await writeFile(join(t.root, ".env"), "[.*]");
    await writeFile(join(t.root, "skip.txt"), "random");
    const req = { op: "search" as const, folderId, target, query: "[.*]" };
    const r = FolderCallResult.parse(await run(req));
    expect(r).toMatchObject({
      kind: "search",
      matches: [{ path: "notes/ok.txt", snippet: expect.stringContaining("[.*]") }],
    });
    if (r.kind !== "search") throw Error();
    expect(Buffer.byteLength(r.matches[0]!.snippet)).toBeLessThanOrEqual(256);
    for (let i = 0; i <= FOLDER_LIMITS.matches; i++) await writeFile(join(t.root, "a" + i), "[.*]");
    const limited = FolderCallResult.parse(await run(req));
    expect(limited).toMatchObject({ kind: "search", limited: true });
    if (limited.kind !== "search") throw Error();
    expect(limited.matches.length).toBe(25);
    await mkdir(join(t.root, "huge"));
    for (let i = 0; i <= FOLDER_LIMITS.nodes; i++) await writeFile(join(t.root, "huge", "x" + i), "");
    expect(await run({ ...req, target: { kind: "directory", path: "huge" } })).toMatchObject({
      kind: "search",
      limited: true,
    });
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
}, 20000);
