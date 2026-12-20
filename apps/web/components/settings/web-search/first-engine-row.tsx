import type { WebResearchSettingsView } from "@ocw/contracts";
import { useId } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { providerStateWord } from "@/lib/web-research-model";

export function FirstEngineRow({
  view,
  pending,
  onChange,
}: {
  view: WebResearchSettingsView;
  pending?: boolean;
  onChange: (value: WebResearchSettingsView["firstEngine"]) => void;
}) {
  const id = useId();
  const choices = (["searxng", "duckduckgo"] as const).map((value) => {
    const provider = view.providers.find((p) => p.id === value);
    const label = provider?.label ?? (value === "duckduckgo" ? "DuckDuckGo" : "SearXNG");
    const state = !provider
      ? "not_set_up"
      : !provider.enabled && provider.state !== "not_set_up"
        ? "off"
        : provider.state;
    return {
      value,
      label,
      reason: state === "off" || state === "not_set_up" ? providerStateWord(state) : null,
    };
  });
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div>
        <p className="font-medium text-sm">Ask first</p>
        <p id={id} className="text-muted-foreground text-xs">
          The other engine answers when this one fails or finds nothing.
        </p>
      </div>
      <Select
        value={view.firstEngine}
        items={choices}
        disabled={view.off || pending}
        onValueChange={(value) => {
          if (value) onChange(value);
        }}
      >
        <SelectTrigger
          aria-label="Ask first"
          aria-busy={pending || undefined}
          aria-describedby={view.off ? `${id} web-off-banner` : id}
          data-testid="web-first-engine"
          className="w-40 shrink-0 max-lg:h-11"
        />
        <SelectContent>
          {choices.map(({ value, label, reason }) => (
            <SelectItem key={value} className="max-lg:min-h-11" disabled={!!reason} value={value}>
              {label}
              {reason ? ` · ${reason}` : ""}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </li>
  );
}
