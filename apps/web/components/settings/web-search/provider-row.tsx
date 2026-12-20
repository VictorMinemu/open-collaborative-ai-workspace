import type { WebProviderView, WebQuestionKind } from "@ocw/contracts";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useId } from "react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { providerStateWord } from "@/lib/web-research-model";
import { EnginesDisclosure } from "./engines-disclosure";
import { HealthLine } from "./health-bar";

const serves: Record<WebQuestionKind, string> = {
  quick_fact: "Quick facts",
  research: "Research",
  code: "Code",
  news: "News",
  legal_es: "Spanish law",
  general: "General",
};

function servesText(provider: WebProviderView) {
  if (provider.id === "nominatim") return "Places";
  return provider.serves.map((kind, i) => (i === 0 ? serves[kind] : serves[kind].toLowerCase())).join(", ");
}

export const movedText = {
  up: "Moved ahead in its layer: its results get read and cited more.",
  down: "Moved to the end of its layer: blocked or failing in over half its calls.",
};

interface Props {
  provider: WebProviderView;
  pending?: boolean;
  off?: boolean;
  directOff?: boolean;
  onToggle: (enabled: boolean) => void;
}

export function ProviderRow({ provider, pending, off, directOff, onToggle }: Props) {
  const { state, label } = provider;
  const id = useId();
  const { disabledReason, moved } = provider;
  const disabled = off || directOff || pending || !provider.toggleable || state === "not_set_up";
  const reason =
    disabledReason === "last_on" ? (
      "Keep at least one provider on. To stop web search, turn Internet off in Bot policy and Web off for AI chats."
    ) : disabledReason === "not_set_up" || state === "not_set_up" ? (
      <>
        Start the search profile and set <code>OCW_SEARXNG_URL</code>.
      </>
    ) : null;
  const describedBy = [id, off && "web-off-banner", directOff && "web-direct-off", reason && `${id}-reason`]
    .filter(Boolean)
    .join(" ");
  const MoveIcon = moved === "up" ? ArrowUp : ArrowDown;
  return (
    <li
      className="grid min-h-16 grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-4 py-3"
      data-testid="web-provider"
      data-provider={provider.id}
      data-state={state}
    >
      <div className="min-w-0 wrap-anywhere">
        <p className="font-medium text-sm">{label}</p>
        <p id={id} className="text-muted-foreground text-xs">
          {servesText(provider)}
        </p>
      </div>
      <span
        className="col-start-1 inline-flex items-center gap-1.5 font-medium text-xs sm:col-start-2 sm:row-start-1 sm:justify-self-end"
        data-testid="web-provider-state"
      >
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            state === "working"
              ? "bg-emerald-600 dark:bg-emerald-400"
              : state === "failing"
                ? "bg-red-600 dark:bg-red-400"
                : state === "resting"
                  ? "bg-amber-500 dark:bg-amber-400"
                  : "bg-muted-foreground",
          )}
        />
        {providerStateWord(state, provider.cooldownUntil)}
      </span>
      <Switch
        className="col-start-2 row-span-2 row-start-1 self-center justify-self-end max-lg:after:absolute max-lg:after:-inset-x-1 max-lg:after:-inset-y-3 sm:row-span-1 sm:row-start-2"
        checked={provider.enabled}
        onCheckedChange={onToggle}
        disabled={disabled}
        aria-busy={pending || undefined}
        aria-label={label}
        aria-describedby={describedBy}
        data-testid="web-provider-switch"
      />
      <div className="col-span-2 grid gap-1 sm:col-span-1 sm:col-start-1 sm:row-start-2">
        <HealthLine health={provider.health} />
        {reason && (
          <p id={`${id}-reason`} className="wrap-anywhere text-muted-foreground text-xs">
            {reason}
          </p>
        )}
        {moved && (
          <p
            data-testid="web-provider-moved"
            className="flex items-start gap-1 text-muted-foreground text-xs"
          >
            <MoveIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
            {movedText[moved]}
          </p>
        )}
      </div>
      {provider.id === "searxng" && provider.engines?.length && state !== "not_set_up" ? (
        <EnginesDisclosure engines={provider.engines} disabled={off} />
      ) : null}
    </li>
  );
}
