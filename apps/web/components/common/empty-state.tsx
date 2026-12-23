import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon: Icon,
  title,
  description,
  children,
  className,
}: {
  icon: LucideIcon;
  title: string;
  /** The sentence under the title; leave it out when the title says everything (N2). */
  description?: ReactNode;
  /** Actions (buttons). */
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 flex-col items-center justify-center px-5 py-10 text-center sm:py-16",
        className,
      )}
    >
      <div
        aria-hidden
        className="mb-4 flex size-12 items-center justify-center rounded-2xl bg-brand-soft/70 text-brand-soft-foreground"
      >
        <Icon className="size-[22px]" strokeWidth={1.75} />
      </div>
      <h2 className="max-w-sm text-balance font-semibold text-lg tracking-tight [overflow-wrap:anywhere]">
        {title}
      </h2>
      {description ? (
        <p className="mt-1.5 max-w-sm text-pretty text-muted-foreground text-sm leading-relaxed [overflow-wrap:anywhere]">
          {description}
        </p>
      ) : null}
      {children ? (
        <div className="mt-5 flex max-w-full flex-wrap items-center justify-center gap-2">{children}</div>
      ) : null}
    </div>
  );
}
