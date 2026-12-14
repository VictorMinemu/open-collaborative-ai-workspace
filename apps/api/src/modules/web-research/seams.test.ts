import { WEB_PROVIDER_IDS, WEB_PROVIDER_LAYER, WEB_QUESTION_KINDS } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  createWebResearchModule,
  markSourcesCited,
  researchEvidence,
  scopedSources,
  UNTRUSTED_PREFIX,
} from "./index";
import { defaultOrder } from "./order";
import { PROVIDER_GROUPS, providers, providersFor } from "./providers/registry";
import { allocateSourceIds, resolveSourceTargets } from "./sources";

it("each provider belongs to one group and all six groups are wired to the contract", () => {
  expect(Object.keys(PROVIDER_GROUPS)).toHaveLength(6);
  expect(Object.values(PROVIDER_GROUPS).flat().sort()).toEqual([...WEB_PROVIDER_IDS].sort());
  for (const id of WEB_PROVIDER_IDS)
    expect(providers[id]).toMatchObject({
      id,
      layer: WEB_PROVIDER_LAYER[id],
      search: expect.any(Function),
      capabilities: { search: true },
    });
  for (const kind of WEB_QUESTION_KINDS) {
    const available = providersFor(kind).map((p) => p.id);
    expect(available.length).toBeGreaterThan(0);
    for (const id of defaultOrder("duckduckgo")[kind].flatMap((s) => s.providers))
      expect(available).toContain(id);
  }
});
it("the API exposes scoped reads and evidence via the module boundary", () => {
  for (const entry of [
    createWebResearchModule,
    allocateSourceIds,
    resolveSourceTargets,
    scopedSources,
    markSourcesCited,
    researchEvidence,
  ])
    expect(entry).toBeTypeOf("function");
  expect(UNTRUSTED_PREFIX.length).toBeGreaterThan(0);
});
