import { Hand } from "lucide-react";

/**
 * The "Needs you" marker (07.24 D-04; UI-SPEC § 4.1) on agent chat rows and the DM row while something waits for the
 * viewer's decision. It reuses the look of the Work Zone "Approval" reason (07.10) without sharing its component, so
 * the Work Zone sidebar stays as it is. `label` shows the words; `icon` is for tight rows and names itself to screen
 * readers only.
 */
export function NeedsYouMarker({ variant }: { variant: "label" | "icon" }) {
  return (
    <span
      data-testid="needs-you-marker"
      data-variant={variant}
      className="inline-flex shrink-0 items-center gap-1 font-medium text-[12px] text-amber-700 dark:text-amber-400"
    >
      <Hand className="size-3" aria-hidden />
      {variant === "label" ? "Needs you" : <span className="sr-only">needs you</span>}
    </span>
  );
}
