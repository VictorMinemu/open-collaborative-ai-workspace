import type { Core } from "../../core";

/** No tenant is set for this bounded maintenance function. It can only delete expired rows. */
export async function handleWebCachePurge(core: Pick<Core, "db">) {
  const limit = 1000;
  let total = 0;
  for (let batch = 0; batch < 50; batch++) {
    const result = await core.db.pool.query<{ n: number }>("select app.purge_web_cache($1) as n", [limit]);
    const n = Number(result.rows[0]?.n ?? 0);
    total += n;
    if (n < limit) break;
  }
  return total;
}
export function registerWebCachePurge(core: Core) {
  core.jobs.schedule("web.cache_purge", "17 3 * * *");
  core.jobs.work("web.cache_purge", async () => {
    await handleWebCachePurge(core);
  });
}
