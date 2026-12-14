"use client";
import {
  WEB_DEFERRED_GROUPS,
  type WebEvalLatest,
  type WebResearchSettingsPatch,
  type WebResearchSettingsView,
} from "@ocw/contracts";
import { Section } from "../settings-primitives";
import { DeferredRow } from "./deferred-row";
import { FirstEngineRow } from "./first-engine-row";
import { LayerSection } from "./layer-section";
import { ModelLayerRow } from "./model-layer-row";
import { OffBanner } from "./off-banner";
import { OrderByKind } from "./order-by-kind";
import { ProviderRow } from "./provider-row";
import { ResearchLimitsForm } from "./research-limits-form";
import { SpanishCheckCard } from "./spanish-check-card";

function summaryText({ searches, answeredPct, failing }: WebResearchSettingsView["summary"]) {
  if (!searches) return "No searches in the last 7 days.";
  const warning = failing ? ` · ${failing} ${failing === 1 ? "provider" : "providers"} failing often` : "";
  return `Last 7 days: ${searches.toLocaleString("en")} ${searches === 1 ? "search" : "searches"} · ${answeredPct}% answered${warning}`;
}

interface Props {
  view: WebResearchSettingsView;
  pending?: ReadonlySet<string>;
  conflict?: boolean;
  latest?: WebEvalLatest;
  starting?: boolean;
  onRun: () => void;
  onRetryCheck?: () => void;
  onPatch: (change: Omit<WebResearchSettingsPatch, "version">) => void;
}

export function WebSearchSettings({
  view,
  pending,
  onPatch,
  conflict,
  latest,
  starting,
  onRun,
  onRetryCheck,
}: Props) {
  const providers = (layer: "direct" | "engines") =>
    view.providers
      .filter((p) => p.layer === layer)
      .map((provider) => (
        <ProviderRow
          key={provider.id}
          provider={provider}
          off={view.off}
          directOff={layer === "direct" && view.directOff}
          pending={pending?.has(provider.id)}
          onToggle={(enabled) => onPatch({ providers: { [provider.id]: enabled } })}
        />
      ));
  return (
    <div className="grid min-w-0 gap-10" data-testid="web-search-settings">
      {view.off && <OffBanner />}
      <Section
        title="Providers"
        description="Bots and AI chats try these in order, by the kind of question. When one fails or is blocked, the next one answers. Errors include timeouts."
      >
        <p data-testid="web-summary" className="text-muted-foreground text-xs tabular-nums">
          {summaryText(view.summary)}
        </p>
        <LayerSection
          id="direct"
          label="Direct sources"
          caption="Free public sources, asked first for the questions they fit"
        >
          {view.directOff && <OffBanner direct />}
          {providers("direct")}
          <DeferredRow group={WEB_DEFERRED_GROUPS[0]} />
        </LayerSection>
        <LayerSection id="model" label="The model's own search">
          <ModelLayerRow botHostedSearch={view.botHostedSearch} />
        </LayerSection>
        <LayerSection id="engine" label="Search engines" caption="Asked in order until one answers">
          <FirstEngineRow
            view={view}
            pending={pending?.has("firstEngine")}
            onChange={(firstEngine) => onPatch({ firstEngine })}
          />
          {providers("engines")}
        </LayerSection>
        <LayerSection id="deferred" label="Keyed and paid providers">
          {WEB_DEFERRED_GROUPS.slice(1).map((group) => (
            <DeferredRow key={group.id} group={group} />
          ))}
        </LayerSection>
      </Section>
      <OrderByKind providers={view.providers} order={view.order} off={view.off} />
      <SpanishCheckCard
        latest={latest}
        starting={starting}
        off={view.off}
        providers={view.providers}
        onRun={onRun}
        onRetry={onRetryCheck}
      />
      <ResearchLimitsForm
        key={JSON.stringify([view.research.limits, conflict])}
        research={view.research}
        pending={pending?.has("researchLimits")}
        off={view.off}
        conflict={conflict}
        onSave={(researchLimits) => onPatch({ researchLimits })}
      />
    </div>
  );
}
