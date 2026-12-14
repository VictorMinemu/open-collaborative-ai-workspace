import type { WebEngineView } from "@ocw/contracts";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { providerStateWord } from "@/lib/web-research-model";
import { HealthLine } from "./health-bar";

const FIRST = 7;
function stateOf({ state, health }: WebEngineView) {
  if (health.blocked > 0 && health.answered === 0) return "Blocked";
  return state === "working" ? "Answering" : providerStateWord(state);
}

export function EnginesDisclosure({ engines, disabled }: { engines: WebEngineView[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const blocked = engines.filter((engine) => stateOf(engine) === "Blocked").length;
  const id = useId();
  return (
    <div className="col-span-2">
      <Button
        type="button"
        variant="ghost"
        data-testid="web-engines-toggle"
        className="min-h-11 w-full justify-start"
        disabled={disabled}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <ChevronDown aria-hidden className={cn("motion-safe:transition-transform", open && "rotate-180")} />
        Engines ({engines.length}){blocked > 0 ? ` · ${blocked} blocked` : ""}
      </Button>
      <div id={id} hidden={!open} className="ml-4 border-l pl-4">
        <ul className="grid gap-3" id={`${id}-list`}>
          {(all ? engines : engines.slice(0, FIRST)).map((engine) => (
            <li key={engine.id} data-testid="web-engine" data-engine={engine.id}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="min-w-0 wrap-anywhere font-medium text-[13px]">{engine.label}</span>
                <span className="font-medium text-xs">{stateOf(engine)}</span>
              </div>
              <HealthLine health={engine.health} />
            </li>
          ))}
        </ul>
        {engines.length > FIRST && (
          <Button
            variant="ghost"
            size="sm"
            className="max-lg:h-11"
            type="button"
            disabled={disabled}
            aria-controls={`${id}-list`}
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer engines" : "Show all engines"}
          </Button>
        )}
        <p className="mt-2 text-muted-foreground text-xs">
          Engines are chosen in SearXNG's settings on the server.
        </p>
      </div>
    </div>
  );
}
