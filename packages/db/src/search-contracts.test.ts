import {
  BOT_TASK_KINDS,
  RESEARCH_DEPTHS,
  RESEARCH_END_REASONS,
  RESEARCH_PHASES,
  SEARCH_CHUNK_KINDS,
  SEARCH_DOCUMENT_KINDS,
  SUBQUESTION_STATES,
  WEB_PROVIDER_IDS,
  WEB_READ_OUTCOMES,
  WEB_SOURCE_SCOPES,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  botTasks,
  researchRuns,
  researchSubquestions,
  searchChunks,
  searchDocuments,
  webProviderStats,
  webResearchSettings,
  webSources,
} from "./schema/app";

it("keeps the scope, provider, outcome, research and search constraints aligned with published contracts", () => {
  expect(webSources.scopeKind.enumValues).toEqual(WEB_SOURCE_SCOPES);
  expect(webSources.readOutcome.enumValues).toEqual(WEB_READ_OUTCOMES);
  expect(webSources.provider.enumValues).toEqual([...WEB_PROVIDER_IDS, "direct"]);
  expect(webProviderStats.provider.enumValues).toEqual([...WEB_PROVIDER_IDS, "direct"]);
  expect(webResearchSettings.disabledProviders.enumValues).toEqual(WEB_PROVIDER_IDS);
  expect(researchRuns.depth.enumValues).toEqual(RESEARCH_DEPTHS);
  expect(researchRuns.phase.enumValues).toEqual(RESEARCH_PHASES);
  expect(researchRuns.endReason.enumValues).toEqual(RESEARCH_END_REASONS);
  expect(researchSubquestions.state.enumValues).toEqual(SUBQUESTION_STATES);
  expect(searchDocuments.sourceKind.enumValues).toEqual(SEARCH_DOCUMENT_KINDS);
  expect(searchChunks.sourceKind.enumValues).toEqual(SEARCH_CHUNK_KINDS);
  expect(botTasks.kind.enumValues).toEqual(BOT_TASK_KINDS);
});
