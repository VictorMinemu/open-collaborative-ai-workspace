// Migrates a database of its own and prints its definitions, for `pnpm verify` when the migrations changed and it has
// to tell which tests that concerns (`../used-database.mjs`). Run with the `tsx` of `packages/db`.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { startTestDatabase } from "../../packages/db/src/testing.ts";
import { readDatabase } from "../used-database.mjs";

const pg = createRequire(new URL("../../packages/db/package.json", import.meta.url))("pg");
const [out] = process.argv.slice(2);
if (!out) throw new Error("usage: read-database.ts <file>");
const db = await startTestDatabase(undefined, { dedicated: true });
try {
  const client = new pg.Client({ connectionString: db.superuserUrl });
  await client.connect();
  writeFileSync(out, JSON.stringify(await readDatabase(client)));
  await client.end();
} finally {
  await db.stop();
}
