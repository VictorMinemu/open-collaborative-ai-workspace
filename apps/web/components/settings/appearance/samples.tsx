import { APP_ACCENT, APPEARANCE_SURFACES, type AppearanceChoice, accentPalette } from "@ocw/contracts";
import { cn } from "@/lib/utils";

/** Small drawings of each choice. Decoration: the option's own words say what it is. */

const INK = { light: "#18181b", dark: "#f3f3f5" } as const;

function Window({ mode, className }: { mode: "light" | "dark"; className?: string }) {
  const surface = APPEARANCE_SURFACES[mode];
  const line = { backgroundColor: INK[mode], opacity: 0.22 };
  return (
    <span className={cn("flex h-full w-full", className)} style={{ backgroundColor: surface.background }}>
      <span className="grid w-1/4 content-start gap-1 p-1.5" style={{ backgroundColor: surface.muted }}>
        <span className="h-1 rounded-full bg-primary" />
        <span className="h-1 rounded-full" style={line} />
        <span className="h-1 rounded-full" style={line} />
      </span>
      <span className="grid flex-1 content-start gap-1.5 p-2">
        <span className="h-1 w-3/4 rounded-full" style={line} />
        <span className="h-1 w-1/2 rounded-full" style={line} />
        <span className="mt-1 h-2 w-1/3 rounded-full bg-primary" />
      </span>
    </span>
  );
}

export function ThemeSample({ theme }: { theme: "light" | "dark" | "system" }) {
  return (
    <span aria-hidden className="relative block h-16 overflow-hidden rounded-lg border">
      <Window mode={theme === "dark" ? "dark" : "light"} />
      {theme === "system" ? (
        <span className="absolute inset-0 [clip-path:inset(0_0_0_50%)]">
          <Window mode="dark" />
        </span>
      ) : null}
    </span>
  );
}

export function ChatSample({ style }: { style: NonNullable<AppearanceChoice["chatStyle"]> }) {
  const [side, bubbles] = style.split("_");
  const mine = side === "column" ? "" : "ml-auto";
  // Standard: only what I ask an agent has a bubble, on the right.
  const theirs = bubbles ? "rounded-md bg-muted-foreground/25 p-1.5" : "";
  const own = bubbles || side === "standard" ? "rounded-md bg-primary/25 p-1.5" : "";
  const line = "block h-1 rounded-full";
  return (
    <span aria-hidden className="grid h-16 content-center gap-1.5 rounded-lg border bg-background px-2.5">
      <span className={cn("grid w-3/5 gap-1", theirs)}>
        <span className={cn(line, "bg-foreground/35")} />
        {bubbles ? null : <span className={cn(line, "w-2/3 bg-foreground/35")} />}
      </span>
      <span className={cn("grid w-2/5 gap-1", mine, own)}>
        <span className={cn(line, "bg-primary")} />
      </span>
    </span>
  );
}

/** A button and a link in both modes, in the exact colours the app will use. */
export function AccentSample({ accent, mode }: { accent: string; mode: "light" | "dark" }) {
  const colors = accentPalette(accent)[mode];
  const own = accent === APP_ACCENT;
  return (
    <div
      aria-hidden
      data-testid={`accent-sample-${mode}`}
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border p-3"
      style={{ backgroundColor: APPEARANCE_SURFACES[mode].background, color: INK[mode] }}
    >
      <span
        className="rounded-md px-3 py-1.5 font-medium text-[13px]"
        style={{ backgroundColor: colors.primary, color: own ? "#fafafa" : colors.primaryForeground }}
      >
        Button
      </span>
      <span
        className="font-medium text-[13px] underline underline-offset-4"
        style={{ color: colors.primaryText }}
      >
        Link
      </span>
      <span
        className="rounded-full px-2 py-0.5 font-medium text-[11px]"
        style={{ backgroundColor: colors.brandSoft, color: colors.brandSoftForeground }}
      >
        Label
      </span>
    </div>
  );
}
