import { GrowthRunDetail } from "@ocw/contracts";
import { growthContext } from "./testing-growth-review";
import type { GrowthWorld } from "./testing-memory-growth";
import { ok } from "./testing-skills";

/** Advance only the real preference cursor. The registered queue, authorization,
 * evidence, worker and output checks stay in the path. */
export function growthWorker(s: GrowthWorld) {
  const { deps, owner, asOwner, enroll } = growthContext(s);
  const { jobs } = deps.core;
  const detail = async (id: string) =>
    GrowthRunDetail.parse(
      await ok(s.ana.request("GET", `/api/v1/me/agents/${s.nova}/memory-review/runs/${id}`)),
    );
  const queue = async () => {
    await s.su.query(
      "update app.memory_growth_settings set next_run=clock_timestamp() where agent_id=$1 and enabled",
      [s.nova],
    );
    await asOwner((tx) => jobs.sendInTx(tx, "memory_growth.tick", {}));
    await jobs.drain("memory_growth.tick");
    const result = await s.su.query<{ id: string }>(
      "select id from app.memory_growth_runs where agent_id=$1 and state='queued' order by created_at desc limit 1",
      [s.nova],
    );
    const id = result.rows[0]?.id;
    if (!id) throw Error("Missing job from the registered tick");
    return { ...owner, runId: id };
  };
  const drain = () => jobs.drain("memory_growth.run");
  const deliver = (id: string) =>
    asOwner((tx) => jobs.sendInTx(tx, "memory_growth.run", { ...owner, runId: id }));
  return { deps, owner, enroll, asOwner, queue, drain, deliver, detail };
}
