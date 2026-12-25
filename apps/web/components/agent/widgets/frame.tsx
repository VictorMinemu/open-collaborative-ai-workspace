import type { ReactNode } from "react";
export function Frame({
  title,
  source,
  children,
  action,
}: {
  title: string;
  source: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section
      data-testid="chat-widget"
      aria-label={title}
      className="my-1 w-full min-w-0 max-w-xl rounded-2xl border bg-card p-4 text-card-foreground shadow-xs sm:p-5"
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-40 wrap-anywhere">
          <h3 className="text-base leading-snug font-semibold tracking-tight">{title}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{source}</p>
        </div>
        {action}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}
