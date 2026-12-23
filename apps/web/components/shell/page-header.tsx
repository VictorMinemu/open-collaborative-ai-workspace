import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Top bar of a page's content column. */
export function PageHeader({
  title,
  description,
  icon,
  actions,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-2 sm:px-6 md:min-h-16",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 basis-36 items-center gap-2.5">
        {icon ? <span className="shrink-0 text-muted-foreground [&_svg]:size-[18px]">{icon}</span> : null}
        <div className="min-w-0">
          <h1 className="truncate font-semibold text-base tracking-tight">{title}</h1>
          {description ? (
            <p className="line-clamp-2 text-muted-foreground text-[12.5px] leading-4 [overflow-wrap:anywhere]">
              {description}
            </p>
          ) : null}
        </div>
      </div>
      {actions ? <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}
