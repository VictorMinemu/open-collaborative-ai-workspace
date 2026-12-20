import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { chatModelsFor } from "../agent";

/** The cell uses the same bounded policy as the chat picker, including reserved automation models. */
export async function cellExtraModelRefs(core: Core, tx: Tx): Promise<Map<string, string[]>> {
  const refs = new Map<string, string[]>();
  for (const [id, models] of await chatModelsFor(core, tx))
    if (models.cellRefs.length) refs.set(id, models.cellRefs);
  return refs;
}
