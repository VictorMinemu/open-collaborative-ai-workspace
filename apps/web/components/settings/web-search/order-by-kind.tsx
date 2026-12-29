import {
  WEB_QUESTION_KINDS,
  type WebProviderId,
  type WebProviderView,
  type WebQuestionKind,
  type WebResearchSettingsView,
} from "@ocw/contracts";
import { ArrowDown, ArrowRight, ArrowUp } from "lucide-react";
import { Fragment } from "react";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { chainSteps } from "@/lib/web-research-model";
import { movedText } from "./provider-row";

export const kindLabels: Record<WebQuestionKind, string> = {
  quick_fact: "Quick fact",
  news: "News",
  code: "Code",
  legal_es: "Spanish law",
  research: "Research",
  general: "General",
};

const caption: Record<WebQuestionKind, string> = {
  quick_fact: "Who, what and when: short answers",
  news: "Recent events",
  code: "Errors, libraries and repositories",
  legal_es: "BOE, laws and decrees",
  research: "Papers, studies and DOIs",
  general: "Everything else",
};

type ChainProps = Pick<WebResearchSettingsView, "order" | "providers">;

function ProviderChip({
  id,
  provider,
  learned,
}: {
  id: WebProviderId;
  provider?: WebProviderView;
  learned: boolean;
}) {
  const move = learned ? provider?.moved : undefined;
  const Icon = move === "up" ? ArrowUp : ArrowDown;
  const chip = (
    <Badge variant="outline" className="max-w-full whitespace-normal wrap-anywhere">
      {provider?.label ?? id}
      {move && (
        <>
          <Icon className="size-2.5" aria-hidden />
          <span className="sr-only">{move === "up" ? "moved up" : "moved to the end"}</span>
        </>
      )}
    </Badge>
  );
  return move ? (
    <Tooltip content={movedText[move]} className="max-w-72">
      {chip}
    </Tooltip>
  ) : (
    chip
  );
}

function ChainView({
  providers,
  order,
  mode,
  kind,
}: ChainProps & { mode: keyof ChainProps["order"]; kind: WebQuestionKind }) {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const learned = mode === "learned";
  const disabled = new Set(
    providers.filter((p) => !p.enabled || p.state === "off" || p.state === "not_set_up").map((p) => p.id),
  );
  const steps = chainSteps(order[mode][kind], learned ? disabled : undefined);
  const skipped = learned
    ? [...new Set([...order.default[kind], ...order.learned[kind]].flatMap((step) => step.providers))].filter(
        (id) => disabled.has(id),
      )
    : [];
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      {steps.map((step, index) => (
        <Fragment key={step.join("-")}>
          {index > 0 && (
            <>
              <ArrowRight className="size-3 text-muted-foreground" aria-hidden />
              <span className="sr-only">, then </span>
            </>
          )}
          <span
            className={cn(
              "inline-flex max-w-full flex-wrap items-center gap-1",
              step.length > 1 && "rounded-md border border-dashed px-1 py-0.5",
            )}
          >
            {step.length > 1 && <span className="sr-only">together: </span>}
            {step.map((id, i) => (
              <Fragment key={id}>
                {i > 0 && (
                  <>
                    <span aria-hidden className="text-muted-foreground text-xs">
                      +
                    </span>
                    <span className="sr-only">{i === step.length - 1 ? " and " : ", "}</span>
                  </>
                )}
                <ProviderChip id={id} provider={byId.get(id)} learned={learned} />
              </Fragment>
            ))}
          </span>
        </Fragment>
      ))}
      {skipped.length > 0 && (
        <span className="wrap-anywhere text-muted-foreground text-xs">
          Off: {skipped.map((id) => byId.get(id)?.label ?? id).join(", ")}.
        </span>
      )}
    </span>
  );
}

export function OrderByKind({ off, providers, order }: ChainProps & { off?: boolean }) {
  return (
    <section aria-labelledby="order-heading">
      <Tabs variant="segmented" defaultValue="learned" className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="order-heading" className="font-semibold text-[15px] tracking-tight">
            Order by kind of question
          </h2>
          <TabsList data-testid="web-order-view" aria-label="Provider order" className="max-lg:h-auto">
            <TabsTrigger className="max-lg:h-11" disabled={off} value="learned">
              Learned
            </TabsTrigger>
            <TabsTrigger className="max-lg:h-11" disabled={off} value="default">
              Default
            </TabsTrigger>
          </TabsList>
        </div>
        {(["learned", "default"] as const).map((mode) => (
          <TabsContent key={mode} value={mode} className="divide-y rounded-2xl border bg-card">
            {WEB_QUESTION_KINDS.map((kind) => (
              <p
                key={kind}
                data-testid="web-order-row"
                data-kind={kind}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-baseline"
              >
                <span className="shrink-0 font-medium text-sm sm:w-32" title={caption[kind]}>
                  {kindLabels[kind]}
                  <span className="sr-only">. {caption[kind]}</span>
                </span>
                <ChainView order={order} mode={mode} kind={kind} providers={providers} />
              </p>
            ))}
          </TabsContent>
        ))}
        <p className="text-muted-foreground text-xs">
          Tandem reorders providers inside a layer from the last 7 days, never across layers. Switch a
          provider off to skip it.
        </p>
      </Tabs>
    </section>
  );
}
