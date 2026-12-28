import { cn } from "@/lib/utils";

/**
 * Phase 33 D-01 (UI-SPEC § 2): the onboarding fog. Large soft colour clouds that drift slowly behind a light surface,
 * at full strength behind the hero (`variant="hero"`, four clouds) and faintly in the agent chat's tray while the
 * interview runs (`variant="subtle"`, three clouds, no warm). Phase 34 adds `variant="band"` (34 UI-SPEC § 1.2): the
 * same three clouds in the 64 px band on top of the WhatsApp link card, always rendered with `motion="off"`. Pure CSS from the `--fog-*` tokens and the marked
 * `.ocw-fog` block in `app/globals.css`: no hooks, no timers, no canvas, transform-only motion. `motion="off"` freezes
 * the clouds in place; `leaving` fades the box out (the caller unmounts it after 600 ms). Decorative only: hidden from
 * assistive tech, never receives pointer events, never carries text.
 */
export function FogBackground({
  variant,
  motion = "on",
  leaving = false,
  className,
}: {
  variant: "hero" | "subtle" | "band";
  motion?: "on" | "off";
  leaving?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn("ocw-fog", className)}
      data-variant={variant}
      data-motion={motion}
      data-leaving={leaving ? "" : undefined}
      aria-hidden="true"
      data-testid="fog-background"
    >
      <div className="ocw-fog__layer" data-cloud="indigo" />
      <div className="ocw-fog__layer" data-cloud="violet" />
      <div className="ocw-fog__layer" data-cloud="blue" />
      {variant === "hero" ? <div className="ocw-fog__layer" data-cloud="warm" /> : null}
    </div>
  );
}
