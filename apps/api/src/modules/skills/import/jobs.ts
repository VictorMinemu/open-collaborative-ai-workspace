import type { JobData } from "../../../lib/jobs";
import type { SkillsCtx } from "../index";
import { handleSkillImportParse as parseImport } from "./service";

/**
 * `skill_import.parse` [07.27-16, -28] (D-34, D-36): one import's archive parsed in the bounded child, in a tenant
 * transaction as the import's owner (the owner-only policy hides it from anyone else), its candidates scanned into the
 * preview (`service.ts`). Ids only: an Update from source's target is the import row's own `update_skill_id`, read by
 * the handler under the owner's policies, never carried in the payload.
 */
export async function handleSkillImportParse(
  ctx: SkillsCtx,
  data: JobData<"skill_import.parse">,
): Promise<void> {
  await parseImport(ctx.core, ctx.storage, data);
}
