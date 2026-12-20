import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { expect } from "vitest";

/** Inspect the actual descriptors that drizzle-kit will generate. No SQL or hand-maintained schema fixture. */
export function inspect(table: PgTable, ...fields: string[]) {
  const cfg = getTableConfig(table);
  expect(cfg.schema).toBe("app");
  const columns = cfg.columns.map((c) => c.name);
  expect(columns, cfg.name).toEqual(expect.arrayContaining(["organization_id", ...fields]));
  expect(cfg.columns.find((c) => c.name === "organization_id")?.notNull).toBe(true);
  for (const fk of cfg.foreignKeys) {
    const { columns, foreignColumns } = fk.reference();
    expect(columns[0]?.name, fk.getName()).toBe("organization_id");
    expect(foreignColumns[0]?.name, fk.getName()).toBe(columns.length === 1 ? "id" : "organization_id");
  }
  const keys = [
    ...cfg.uniqueConstraints.map((k) => k.columns.map((c) => c.name)),
    ...cfg.indexes
      .filter((i) => i.config.unique)
      .map((i) => i.config.columns.map((c) => ("name" in c ? c.name : null))),
    ...cfg.primaryKeys.map((k) => k.columns.map((c) => c.name)),
  ];
  const refs = cfg.foreignKeys.map((k) =>
    k
      .reference()
      .columns.map((c) => c.name)
      .slice(1)
      .join(","),
  );
  return {
    unique: (...names: string[]) => expect(keys, cfg.name).toContainEqual(["organization_id", ...names]),
    refs: (...names: string[]) => expect(refs, cfg.name).toEqual(expect.arrayContaining(names)),
    checks: (...names: string[]) =>
      expect(
        cfg.checks.map((c) => c.name),
        cfg.name,
      ).toEqual(expect.arrayContaining(names)),
    index: (name: string, partial = false) => {
      const entry = cfg.indexes.find((i) => i.config.name === name);
      expect(entry, cfg.name).toBeDefined();
      if (partial) expect(entry?.config.where).toBeDefined();
    },
    excludes: (...names: string[]) => {
      for (const name of names) expect(columns, cfg.name).not.toContain(name);
    },
  };
}
