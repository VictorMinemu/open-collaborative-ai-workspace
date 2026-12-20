import { randomUUID } from "node:crypto";
import type { AgentCard } from "@ocw/contracts";
import { expect, it } from "vitest";
import { mergeCard, shownCard } from "./agent-cards";
import { keepViewerView, miniAppDestination } from "./card-queries";
import { draftLink } from "./mini-app-queries";

const appId = randomUUID(),
  releaseId = randomUUID(),
  versionId = randomUUID();
const live: AgentCard = {
  kind: "mini_app",
  platformOwned: true,
  title: "Mini app",
  fields: [],
  status: "info",
  actions: [],
  version: 1,
  updatedAt: new Date().toISOString(),
  decision: null,
};
const viewed: AgentCard = { ...live, miniApp: { appId, releaseId, state: "current", form: true } };
const draft: AgentCard = { ...live, kind: "mini_app_draft", miniAppDraft: { appId, versionId } };

it("keeps Mini app references out of restored listings, quotes and live merges", () => {
  for (const view of [viewed, draft]) {
    const generic = { ...live, kind: view.kind };
    for (const candidate of [
      keepViewerView(generic, view),
      mergeCard(view, generic),
      mergeCard(undefined, view),
      shownCard(generic, view),
      shownCard(view, undefined),
    ]) {
      expect(candidate.miniApp).toBeUndefined();
      expect(candidate.miniAppDraft).toBeUndefined();
      expect(JSON.stringify(candidate)).not.toContain(appId);
    }
  }
});
it("resolves only a matching platform-owned single-card view to an inert signed-in destination", () => {
  expect(miniAppDestination("mini_app", viewed)).toEqual({ label: "Open form", href: "/mini-apps/" + appId });
  expect(miniAppDestination("mini_app_draft", draft)).toEqual({
    label: "Review draft",
    href: draftLink(appId, versionId),
  });
  expect(
    miniAppDestination("mini_app", { ...live, miniApp: { appId, releaseId, state: "changed" } }),
  ).toEqual({ label: "Review version", href: "/mini-apps/" + appId });
  for (const card of [
    live,
    draft,
    { ...viewed, platformOwned: false },
    { ...viewed, miniAppDraft: draft.miniAppDraft },
    { ...viewed, kind: "generic" as const },
  ]) {
    expect(miniAppDestination("mini_app", card)).toBeNull();
  }
});
