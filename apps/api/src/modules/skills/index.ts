import type { ApiModule, App, Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import { createPermissionService, type PermissionService } from "../organization";
import { registerBotSkillRoutes } from "./bot-routes";
import { registerSkillDraftCardView } from "./card-view";
import { registerSkillDraftUserRoutes } from "./draft-routes";
import { registerGrowthExampleRoutes } from "./growth-example-routes";
import { registerGrowthReviewRoutes } from "./growth-review-routes";
import { registerSkillImportRoutes } from "./import/routes";
import { registerSkillJobs } from "./jobs";
import { registerSkillApprovalKinds } from "./kinds";
import { DEFAULT_SKILL_FILE_BYTES, loadSystemSkills, type SystemSkills } from "./loader";
import { registerSkillPackRoutes } from "./pack-routes";
import { registerSkillReviewLookupRoutes } from "./review-lookup-routes";
import { registerSkillReviewRoutes } from "./review-routes";
import { registerSkillStoreRoutes } from "./routes";
import { registerSkillShareRoutes } from "./share-routes";
import { registerSkillTestRoutes } from "./test-routes";
import { registerSkillWorkingRoutes } from "./working-routes";

export {
  type EffectiveSkill,
  effectiveSkillsForAgent,
  effectiveSkillsForUser,
  isSkillMaintainer,
  SKILL_ACCESS_KINDS,
  type SkillAccess,
  type SkillEffectiveReason,
  type SkillRuleTargetKind,
  type SkillVersionTrust,
  skillAccess,
  skillRuleImpact,
  skillsForAudience,
  skillVersionTrust,
} from "./access";
export { registerBotSkillRoutes } from "./bot-routes";
export {
  type BundleForSessionInput,
  bundleForSession,
  bundleObjectKey,
  bundleSkillIds,
  deviceBundleSource,
  loadBundle,
  type SessionBundle,
  type SessionSkillSet,
  SKILL_BUNDLE_TOP,
  sessionSkillSet,
  withSessionCreator,
} from "./bundle";
export { registerSkillDraftCardView, skillDraftCardView, skillDraftViewById } from "./card-view";
export { ownSkillNamed, planSkillChange, planSkillRewrite, type SkillChangePlan } from "./changes";
export { registerSkillDraftUserRoutes } from "./draft-routes";
export {
  checkSkillDraftLimits,
  closeSkillDraft,
  draftCurrentAndNext,
  isBinaryDraftText,
  KNOWN_OCW_TOOLS,
  loadSkillDraft,
  type PreparedSkillDraft,
  prepareSkillDraft,
  replayedSkillDraft,
  type SkillDraftPayload,
  type SkillDraftRow,
  saveDraftAsVersion,
  skillDraftHash,
  stageSkillDraft,
} from "./drafts";
export {
  listSkillVersionFiles,
  loadSkillVersionFiles,
  readSkillVersionFile,
  readSkillVersionText,
  type SkillFileEntry,
  type SkillFileRead,
  type SkillVersionFile,
  skillTextPage,
} from "./files";
export { stageGrowthSkillDraft, stageGrowthSkillUpdate } from "./growth-drafts";
export { growthExamples } from "./growth-examples";
export { growthVersionPair } from "./growth-manifests";
export {
  type GrowthPublication,
  type GrowthTargetRef,
  growthReviewTargets,
  prepareGrowthReview,
  stageGrowthPublication,
} from "./growth-review";
export { handleSkillImportParse } from "./import/jobs";
export { registerSkillImportRoutes } from "./import/routes";
export {
  type InstallSubject,
  installSkillFor,
  patchSkillInstall,
  type SkillInstallRow,
  uninstallSkillFor,
} from "./installs";
export { registerSkillJobs, SKILL_QUEUES, SkillJobNotImplementedError } from "./jobs";
export { registerSkillApprovalKinds } from "./kinds";
export {
  DEFAULT_SKILL_FILE_BYTES,
  INTERNAL_SKILL_NAMES,
  type LoadSystemSkillsOptions,
  loadSystemSkills,
  type SkillFile,
  type SkillRead,
  type SystemSkill,
  type SystemSkills,
} from "./loader";
export {
  deleteSkillObject,
  getSkillObject,
  handleSkillObjectSweep,
  putSkillObject,
  SkillStorageUnavailableError,
  skillObjectKey,
} from "./objects";
export { registerSkillPackRoutes } from "./pack-routes";
export { getPack, installPackFor, listPacks, requirePack, uninstallPackFor } from "./packs";
export { SKILL_PUBLISH_KIND, skillPublishKind } from "./publish-kind";
export {
  assertNotCatalog,
  assertSkillNotCatalog,
  catalogReadOnly,
  isCatalogSkill,
  SKILL_CATALOG_READ_ONLY,
} from "./read-only";
export { handleSkillReviewExpire } from "./review-jobs";
export { registerSkillReviewLookupRoutes, reviewOfApproval } from "./review-lookup-routes";
export { registerSkillReviewRoutes } from "./review-routes";
export { registerSkillStoreRoutes } from "./routes";
export { SKILL_SAVE_KIND, skillSaveKind } from "./save-kind";
export { handleSkillOfferFanout, handleSkillRequiredFanout } from "./share-jobs";
export { registerSkillShareRoutes } from "./share-routes";
export { createPersonalSkill, createSkillVersion, type SkillVersionInput } from "./store";
export {
  dismissedFor,
  dismissSuggestion,
  type SuggestionItemState,
  type SuggestionRef,
  type SuggestionStates,
  suggestionStates,
} from "./suggestions";
export {
  resolveSkillForTurn,
  skillListingForTurn,
  type TurnSkillAudience,
  type TurnSkillResolution,
  type TurnSkillSubject,
} from "./turn";
export {
  recordSkillUse,
  SKILL_USE_SURFACES,
  type SkillUsage30d,
  type SkillUse,
  type SkillUseSurface,
  skillsLastUsedBy,
  skillsLastUsedByAgent,
  skillUsage30d,
} from "./uses";
export { registerSkillWorkingRoutes } from "./working-routes";

/**
 * Skills (the PRD's Skills service). Phase 07.26 (D-21, D-22): server-shipped, read-only system skills. `about-ocw` is
 * listed (plan 12 serves it through `ocw_skill_read`, plan 27 lists it in every turn); `onboarding` is internal (plan
 * 10 injects it into interview turns through `internal("onboarding")`). Phase 07.27 (D-01 … D-63; ADR-0063): the skill
 * store (personal, team, company and project skills, their immutable versions, installs, shares, mandatory rules,
 * reviews, imports), built by `createSkillsModule` and read only through one helper layer (`access.ts`, `files.ts`,
 * `uses.ts`, `installs.ts`, `objects.ts`): raw SQL over the readable and effective set functions, in the caller's own
 * tenant transaction (never an RLS bypass, never a personal-owner override). The module never logs skill text.
 *
 * This module never imports the Agent Channel, the work-session module or the AI chat module (outline § 0 rec. 5): they
 * import this index.
 */

/** What every skills registrar, job and approval kind works with (one per app, built by `createSkillsModule`). */
export interface SkillsCtx {
  core: Core;
  /** The module's own permission service (stateless; the resolver decides every grain). */
  perms: PermissionService;
  /** The approve-and-apply primitive, where `skill.save` and `skill.publish` are registered. */
  approvals: ApprovalService;
  /** The artifact module's one object storage (skill binaries, bundles, raw imports); null when not configured. */
  storage: ObjectStorage | null;
}

/** The skills module: mounted once in app.ts, and handed to the Agent Channel and the work-session module. */
export type SkillsModule = ApiModule & { readonly ctx: SkillsCtx };

/**
 * Phase 07.27-06 (D-21, D-22, D-36): built in app.ts after the approval module and the artifact storage and before the
 * work-session module. The approval kinds and the card view register at creation, so both registries are filled before
 * any request; the routes and the five queue handlers register once, when the app mounts the module.
 */
export function createSkillsModule(
  core: Core,
  deps: { approvals: ApprovalService; storage: ObjectStorage | null },
): SkillsModule {
  const ctx: SkillsCtx = {
    core,
    perms: createPermissionService(core),
    approvals: deps.approvals,
    storage: deps.storage,
  };
  registerSkillApprovalKinds(ctx);
  registerSkillDraftCardView(ctx);
  return {
    name: "skills",
    ctx,
    register(app: App) {
      // 07.45-08: the static `/skills/packs` paths beside the store routes (find-my-way prefers them over `:id`).
      registerSkillPackRoutes(app, ctx);
      registerSkillStoreRoutes(app, ctx);
      registerSkillWorkingRoutes(app, ctx);
      registerSkillShareRoutes(app, ctx);
      registerSkillReviewRoutes(app, ctx);
      registerGrowthExampleRoutes(app, ctx);
      registerGrowthReviewRoutes(app, ctx);
      registerSkillReviewLookupRoutes(app, ctx);
      registerSkillDraftUserRoutes(app, ctx);
      registerBotSkillRoutes(app, ctx);
      registerSkillImportRoutes(app, ctx);
      registerSkillTestRoutes(app, ctx);
      registerSkillJobs(core.jobs, ctx);
    },
  };
}

let loading: Promise<SystemSkills> | undefined;

/**
 * The shipped system skills, loaded once per process; a rejected load is not kept, so the next call retries. An invalid
 * skill rejects (07.26-12, D-21): `buildApp` awaits this once before any module, so a broken shipped skill stops the
 * API at start-up instead of failing turns later.
 */
export function systemSkills(): Promise<SystemSkills> {
  if (!loading) {
    const pending = loadSystemSkills({
      dir: new URL("./system/", import.meta.url),
      maxFileBytes: DEFAULT_SKILL_FILE_BYTES,
    });
    loading = pending;
    pending.catch(() => {
      if (loading === pending) loading = undefined;
    });
  }
  return loading;
}

export { type Catalog, type CatalogPack, type CatalogSkill, catalogSkills } from "./catalog";
export {
  type CatalogCandidate,
  type CatalogCandidates,
  findCatalogCandidates,
  type RankableSkill,
  type RankedPack,
  type RankedSkill,
  rankSkillCandidates,
  type SkillRanking,
  searchTokens,
} from "./catalog-candidates";
export {
  CATALOG_SYNC_SINGLETON_SECONDS,
  type CatalogSyncCounts,
  enqueueCatalogSync,
  enqueueCatalogSyncForAll,
  handleCatalogSync,
} from "./catalog-sync";
export { ownedSkillExport } from "./export-owned";
export { skillCardFiles } from "./files-card";
