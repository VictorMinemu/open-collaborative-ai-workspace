import type { UnitPersonPreview } from "@ocw/contracts";
import { UserAvatar } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";

/**
 * Up to `max` avatars of a team's people, then a "+{n}" pill for the rest of `total` (UI-SPEC § 3.1). Decorative:
 * the row's accessible name already says how many people there are, so the stack is hidden from assistive technology.
 * Renders nothing for a team with nobody in it.
 */
export function AvatarStack({
  people,
  total,
  max,
  className,
}: {
  people: readonly UnitPersonPreview[];
  total: number;
  max: number;
  className?: string;
}) {
  const shown = people.slice(0, Math.min(max, total));
  const rest = total - shown.length;
  if (total <= 0) return null;
  return (
    <span
      aria-hidden="true"
      data-testid="avatar-stack"
      className={cn("flex shrink-0 -space-x-1.5", className)}
    >
      {shown.map((p) => (
        <UserAvatar
          key={p.userId}
          name={p.displayName}
          src={p.avatarUrl}
          seed={p.userId}
          className="size-6 text-[11px] ring-2 ring-card"
        />
      ))}
      {rest > 0 ? (
        <span className="relative flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-muted px-1 text-[11px] text-muted-foreground tabular-nums ring-2 ring-card">
          +{rest}
        </span>
      ) : null}
    </span>
  );
}
