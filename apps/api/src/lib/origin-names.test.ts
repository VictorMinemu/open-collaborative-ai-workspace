import type { Tx } from "@ocw/db";
import { describe, expect, it, vi } from "vitest";
import { createOriginNames, type OriginNameResolver } from "./origin-names";

/**
 * 07.23-20 (D-07, R8; AGS-06; T-07.23-20-01, T-07.23-20-04): the per-viewer names behind origin chips go through one
 * seam. The module that owns a source registers its resolver; chat asks for many refs at once and gets one batched
 * call per kind. A kind without a resolver names nothing; a resolver that throws names nothing for its refs and the
 * read goes on (inside its own savepoint, so the read's transaction is not aborted).
 */

const A1 = "0f0e0d0c-0b0a-4908-8706-050403020100";
const A2 = "1f0e0d0c-0b0a-4908-8706-050403020101";
const T1 = "2f0e0d0c-0b0a-4908-8706-050403020102";
const VIEWER = "3f0e0d0c-0b0a-4908-8706-050403020103";

/** A transaction stand-in: `transaction` runs its callback with a savepoint handle (here: a marked object). */
function fakeTx() {
  const savepoint = { savepoint: true } as unknown as Tx;
  const transaction = vi.fn(async (fn: (sp: Tx) => Promise<unknown>) => fn(savepoint));
  return { tx: { transaction } as unknown as Tx, savepoint, transaction };
}

const log = () => ({ warn: vi.fn() });

describe("createOriginNames", () => {
  it("returns the registered resolver's names for its refs, one batched call per kind, deduplicated", async () => {
    const names = createOriginNames({ log: log() });
    const resolver = vi.fn<OriginNameResolver>(
      async (_tx, _viewer, ids) =>
        new Map(
          ids.map((id) => [id, { name: id === A1 ? "Morning summary" : null, trigger: "schedule" as const }]),
        ),
    );
    names.register("automation", resolver);
    const { tx, savepoint } = fakeTx();
    const out = await names.resolve(tx, VIEWER, [
      { kind: "automation", refId: A1 },
      { kind: "automation", refId: A2 },
      { kind: "automation", refId: A1 },
    ]);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledWith(savepoint, VIEWER, [A1, A2]);
    expect(out.get("automation")?.get(A1)).toEqual({ name: "Morning summary", trigger: "schedule" });
    expect(out.get("automation")?.get(A2)).toEqual({ name: null, trigger: "schedule" });
  });

  it("names nothing for a kind with no resolver (and calls no resolver for it)", async () => {
    const names = createOriginNames({ log: log() });
    const resolver = vi.fn<OriginNameResolver>(async () => new Map());
    names.register("automation", resolver);
    const { tx, transaction } = fakeTx();
    const out = await names.resolve(tx, VIEWER, [{ kind: "work_session", refId: T1 }]);
    expect(out.get("work_session")).toBeUndefined();
    expect(resolver).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(names.has("automation")).toBe(true);
    expect(names.has("work_session")).toBe(false);
  });

  it("a resolver that throws names nothing for its refs, logs only its kind and code, and the other kinds still resolve", async () => {
    const l = log();
    const names = createOriginNames({ log: l });
    names.register("work_session", async () => {
      throw Object.assign(new Error('relation "secret title" does not exist'), { code: "42P01" });
    });
    names.register(
      "automation",
      async (_tx, _viewer, ids) => new Map(ids.map((id) => [id, { name: "Nightly" }])),
    );
    const { tx } = fakeTx();
    const out = await names.resolve(tx, VIEWER, [
      { kind: "work_session", refId: T1 },
      { kind: "automation", refId: A1 },
    ]);
    expect(out.get("work_session")).toBeUndefined();
    expect(out.get("automation")?.get(A1)).toEqual({ name: "Nightly" });
    expect(l.warn).toHaveBeenCalledTimes(1);
    const [obj] = l.warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(obj).toEqual({ kind: "work_session", code: "42P01" });
    expect(JSON.stringify(l.warn.mock.calls)).not.toContain("secret title");
  });

  it("ignores results for ids it did not ask about", async () => {
    const names = createOriginNames({ log: log() });
    names.register("task", async () => new Map([[A2, { name: "Other goal" }]]));
    const { tx } = fakeTx();
    const out = await names.resolve(tx, VIEWER, [{ kind: "task", refId: T1 }]);
    expect(out.get("task")?.has(A2)).toBe(false);
  });

  it("no refs: no savepoint, an empty answer", async () => {
    const names = createOriginNames({ log: log() });
    names.register("automation", async () => new Map());
    const { tx, transaction } = fakeTx();
    expect((await names.resolve(tx, VIEWER, [])).size).toBe(0);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("refuses a second resolver for the same kind (one owner per source)", () => {
    const names = createOriginNames({ log: log() });
    names.register("automation", async () => new Map());
    expect(() => names.register("automation", async () => new Map())).toThrow(/automation/);
  });
});
