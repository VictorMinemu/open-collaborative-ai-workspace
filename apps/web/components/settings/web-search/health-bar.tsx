import type { WebProviderHealth } from "@ocw/contracts";
import { healthText } from "@/lib/web-research-model";

const segments = [
  ["answered", "bg-emerald-600 dark:bg-emerald-400"],
  ["empty", "bg-muted-foreground/35"],
  ["blocked", "bg-amber-500 dark:bg-amber-400"],
  ["errors", "bg-red-600 dark:bg-red-400"],
] as const;

export function HealthBar({ health }: { health: WebProviderHealth }) {
  if (!health.calls) return null;
  return (
    <span className="hidden h-1.5 w-40 overflow-hidden rounded-full bg-muted sm:flex" aria-hidden>
      {segments.map(([key, className]) => (
        <span key={key} className={className} style={{ width: `${(100 * health[key]) / health.calls}%` }} />
      ))}
    </span>
  );
}

export function HealthLine({ health }: { health: WebProviderHealth }) {
  return (
    <div
      data-testid="web-provider-health"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs tabular-nums"
    >
      <span>{healthText(health)}</span>
      <HealthBar health={health} />
    </div>
  );
}
