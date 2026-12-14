import type { ReactNode } from "react";
export function LayerSection({
  id,
  label,
  caption,
  children,
}: {
  id: "direct" | "model" | "engine" | "deferred";
  label: string;
  caption?: string;
  children?: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-testid={`web-layer-${id}`}
      className="min-w-0 rounded-2xl border bg-card shadow-xs"
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-b px-4 py-3 text-muted-foreground">
        <span className="font-semibold text-[11.5px] uppercase tracking-wide">{label}</span>
        {caption && <span className="text-xs">{caption}</span>}
      </div>
      <ul className="divide-y">{children}</ul>
    </div>
  );
}
