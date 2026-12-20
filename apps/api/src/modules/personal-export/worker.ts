import type { Core } from "../../core";
import { JOB_QUEUES } from "../../lib/jobs";
import { type ExportDeps, exportContext } from "./context";
import { claimExport, heartbeat, rejectBuild } from "./lease";
import { prepareManifest } from "./manifest";
import { publishExport } from "./publish";

/** pg-boss transports exactly the three identifiers. No caller can choose
 * the principal, archive contents, attempt, source paths or storage keys. */
export async function buildExport(core: Core, deps: ExportDeps, payload: unknown) {
  const ticket = JOB_QUEUES["personal_export.build"].parse(payload);
  const lease = await claimExport(core, ticket);
  if (!lease) return false;
  const clock = heartbeat(core, lease);
  try {
    const ctx = exportContext(core, deps);
    const prepared = await prepareManifest(ctx, lease, clock.signal);
    return await publishExport(ctx, lease, prepared, clock.signal);
  } catch (error) {
    await rejectBuild(core, lease, error);
    return false;
  } finally {
    await clock.close();
  }
}
