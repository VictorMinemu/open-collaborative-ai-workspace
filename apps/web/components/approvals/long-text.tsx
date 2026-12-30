"use client";

import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * A focusable named region that scrolls a long text. While part of it is out of sight a button says so and opens all of
 * it: a person must never start an order whose end they did not know was there (ADR-0181).
 */
export function LongText({
  labelledBy,
  testId,
  className,
  maxHeight,
  more,
  children,
  ...rest
}: {
  labelledBy: string;
  testId: string;
  className?: string;
  /** The Tailwind class that limits the height until the reader opens it. */
  maxHeight: string;
  /** The button's words. */
  more: string;
  children: ReactNode;
  "data-whole"?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return (
    <>
      <div
        {...rest}
        ref={box}
        role="region"
        aria-labelledby={labelledBy}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard (axe scrollable-region-focusable)
        tabIndex={0}
        data-testid={testId}
        className={cn(
          "min-w-0 overflow-auto break-words rounded-lg bg-muted/50 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 dark:bg-white/[0.03]",
          className,
          !open && maxHeight,
        )}
      >
        {children}
      </div>
      {cut && !open ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full"
          data-testid={`${testId}-more`}
          onClick={() => {
            setOpen(true);
            box.current?.focus();
          }}
        >
          <ChevronDown aria-hidden /> {more}
        </Button>
      ) : null}
    </>
  );
}
