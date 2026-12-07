import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** 44 px on phones, the desktop density from `sm`. */
export const TOUCH = "h-11 sm:h-9";

/** A native select styled like `ui/input` (labelled by `<label for>`; the OS picker on phones). */
export const NATIVE_SELECT = cn(
  "flex w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm shadow-xs outline-none transition-[color,box-shadow,border-color] dark:bg-input/25",
  "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50",
  "aria-invalid:border-destructive",
  TOUCH,
);

/**
 * 07.19 (D-11): the HR panel's building blocks, shared by every tab so My HR, Settings, People and Month read alike.
 * A section is one card with a visible heading, an optional one-line description and at most one action on the right
 * (it drops below the heading on phones). Tables use `HR_TABLE` classes from `sm` up; phones get stacked items.
 */
export function HrSection({
  title,
  description,
  action,
  children,
  testId,
  className,
  bodyClassName,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
  bodyClassName?: string;
}) {
  const headingId = testId ? `${testId}-heading` : undefined;
  return (
    <section
      aria-labelledby={headingId}
      data-testid={testId}
      className={cn("overflow-hidden rounded-2xl border bg-card shadow-xs", className)}
    >
      <div className="flex flex-col gap-3 border-b px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <div className="min-w-0">
          <h2 id={headingId} className="font-semibold text-[15px] tracking-tight">
            {title}
          </h2>
          {description ? <p className="mt-0.5 text-muted-foreground text-sm">{description}</p> : null}
        </div>
        {action ? <div className="flex shrink-0 max-sm:[&>*]:w-full">{action}</div> : null}
      </div>
      <div className={cn("p-4 sm:p-5", bodyClassName)}>{children}</div>
    </section>
  );
}

/** Class names for the plain tables of the panel (shown from `sm` up). */
export const HR_TABLE = {
  wrap: "hidden sm:block",
  table: "w-full text-sm",
  head: "border-b bg-muted/30 text-left text-muted-foreground text-xs",
  th: "px-4 py-2.5 font-medium sm:first:pl-5 sm:last:pr-5",
  td: "px-4 py-2.5 align-top sm:first:pl-5 sm:last:pr-5",
  body: "divide-y",
  /** The phone layout of the same rows. */
  stacked: "grid divide-y sm:hidden",
} as const;

/** A muted sentence in place of an empty table. */
export function HrEmptyLine({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p data-testid={testId} className="px-4 py-6 text-center text-muted-foreground text-sm sm:px-5">
      {children}
    </p>
  );
}
