import { randomUUID } from "node:crypto";
import { KEY_IMPORT_LIMITS as cap } from "@ocw/contracts";
import { expect, it } from "vitest";
import { runBoundedChild } from "../../lib/bounded-child";
import { previewImport, withSelectedLogins } from "./import-parser";
import { PreviewRows } from "./import-schema";

const document = (items: unknown[]) => Buffer.from(JSON.stringify({ encrypted: false, items }));
const id = randomUUID();
it("caps the stream, document, nesting, selection and decoded strings inclusively", async () => {
  const doc = document([]);
  for (const n of [cap.inputBytes - 1, cap.inputBytes]) {
    const bytes = Buffer.alloc(n, 32);
    doc.copy(bytes);
    expect(await previewImport(id, bytes)).toEqual([]);
  }
  for (const x of [Buffer.alloc(0), Buffer.alloc(cap.inputBytes + 1)])
    await expect(previewImport(id, x)).rejects.toThrow();
  for (const n of [cap.records - 1, cap.records])
    expect(await previewImport(id, document(Array(n).fill({ type: 4 })))).toHaveLength(n);
  await expect(previewImport(id, document(Array(cap.records + 1).fill({ type: 4 })))).rejects.toThrow();
  for (const n of [cap.stringBytes - 1, cap.stringBytes])
    expect(await previewImport(id, document([{ type: 4, notes: "x".repeat(n) }]))).toHaveLength(1);
  await expect(
    previewImport(id, document([{ type: 4, notes: "x".repeat(cap.stringBytes + 1) }])),
  ).rejects.toThrow();
  const depth = (n: number) =>
    document([
      {
        type: 4,
        notes: Array(n - 3)
          .fill(null)
          .reduce((v) => [v], null),
      },
    ]);
  for (const n of [cap.depth - 1, cap.depth]) expect(await previewImport(id, depth(n))).toHaveLength(1);
  await expect(previewImport(id, depth(cap.depth + 1))).rejects.toThrow();
  const fields = (n: number) =>
    document([Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), "x"]))]);
  for (const n of [cap.fields - 1, cap.fields]) expect(await previewImport(id, fields(n))).toHaveLength(1);
  await expect(previewImport(id, fields(cap.fields + 1))).rejects.toThrow();
  const valid = {
    type: 1,
    login: { username: "test", password: "synthetic", uris: [{ uri: "https://portal.example" }] },
  };
  for (const n of [cap.selected - 1, cap.selected, cap.selected + 1]) {
    const action = withSelectedLogins(
      id,
      document(Array(n).fill(valid)),
      Array.from({ length: n }, (_, i) => i + 1),
      async (x) => x.length,
    );
    if (n > cap.selected) await expect(action).rejects.toThrow();
    else expect(await action).toBe(n);
  }
}, 30_000);
it("refuses overlapping parses per person, bounds active children and always releases a slot", async () => {
  const run = (user: string) => previewImport(user, document([]));
  const a = run(id),
    b = run(randomUUID());
  await expect(run(id)).rejects.toThrow();
  await expect(run(randomUUID())).rejects.toThrow();
  await Promise.all([a, b]);
  expect(await run(id)).toEqual([]);
});

it("reaps a missing, stalled, failed or malformed private process without retaining output", async () => {
  const warnings: unknown[] = [];
  for (const mode of ["missing", "stalled", "crash", "truncated", "overflow", "invalid_utf8", "shape"]) {
    const url = new URL(
      mode === "missing" ? "./fixtures/missing.mjs" : "./fixtures/import-failure.mjs",
      import.meta.url,
    );
    let pid = 0;
    const result = await runBoundedChild(url, Buffer.from("synthetic"), {
      ms: mode === "stalled" ? 250 : cap.ms,
      heapMb: cap.heapMb,
      rssMb: cap.rssMb,
      addressSpaceMb: 4096,
      sensitive: true,
      answerMaxBytes: cap.previewBytes,
      args: [mode],
      onSpawn: (id) => {
        pid = id;
      },
      log: {
        warn: (...args: unknown[]) => {
          warnings.push(args);
        },
      },
    });
    if (mode === "shape") {
      if (result.kind !== "answer") throw new Error("Expected an untrusted synthetic reply");
      expect(PreviewRows.safeParse(result.value).success).toBe(false);
    } else expect(result).toEqual({ kind: mode === "stalled" ? "timeout" : "failed" });
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  }
  expect(warnings).toEqual([]);
  expect(await previewImport(id, document([]))).toEqual([]);
}, 20000);
