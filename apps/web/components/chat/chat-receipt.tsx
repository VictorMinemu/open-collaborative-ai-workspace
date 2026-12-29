"use client";

import { ChevronDown, CircleCheck } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useId, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

export const RECEIPT_ACTION =
  "inline-flex min-h-6 items-center gap-1 rounded-sm underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11 max-lg:min-w-11";

/** Links the message that gave the permission, when this surface can. */
export function AllowedByMessage({ href }: { href?: string | undefined }) {
  return href ? (
    <Link href={href} data-testid="chat-receipt-message" className={RECEIPT_ACTION}>
      Allowed by your message
    </Link>
  ) : (
    <span className="inline-flex min-h-6 items-center max-lg:min-h-11">Allowed by your message</span>
  );
}

/**
 * ADR-0150: what an agent did because the person's own message allowed it. One quiet line that names the action, links
 * the message and opens the full card on demand. It asks for nothing.
 */
export function ChatReceipt({
  title,
  note,
  running,
  messageHref,
  openHref,
  undo,
  children,
}: {
  title: string;
  /** What changed, in one line. */
  note?: ReactNode;
  running: boolean;
  messageHref?: string | undefined;
  openHref?: string | undefined;
  /** ADR-0160: takes it back while nothing else happened to it. */
  undo?: { busy: boolean; run: () => void } | undefined;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const details = useId();
  return (
    <div data-testid="chat-receipt" className="mt-1 w-full max-w-[36rem] text-[13px] leading-5">
      <div className="flex min-w-0 items-start gap-2 text-muted-foreground">
        {running ? (
          <Spinner className="mt-0.5 size-4 shrink-0" />
        ) : (
          <CircleCheck
            className="mt-0.5 size-4 shrink-0 text-emerald-700 dark:text-emerald-400"
            aria-hidden
          />
        )}
        <div className="min-w-0">
          <p className="wrap-anywhere text-foreground">
            <span className="sr-only">{running ? "Running: " : "Done: "}</span>
            {title}
          </p>
          {note}
          <div className="flex flex-wrap items-center gap-x-3">
            <AllowedByMessage href={messageHref} />
            {openHref ? (
              <Link href={openHref} data-testid="chat-receipt-open" className={RECEIPT_ACTION}>
                Open
              </Link>
            ) : null}
            {undo ? (
              <button
                type="button"
                disabled={undo.busy}
                data-testid="chat-receipt-undo"
                className={cn(RECEIPT_ACTION, "disabled:opacity-60")}
                onClick={undo.run}
              >
                {undo.busy ? <Spinner className="size-3.5" /> : null}
                Undo
              </button>
            ) : null}
            <button
              type="button"
              aria-expanded={open}
              aria-controls={details}
              data-testid="chat-receipt-details"
              className={RECEIPT_ACTION}
              onClick={() => setOpen(!open)}
            >
              Details
              <ChevronDown
                className={cn(
                  "size-3.5 transition-transform motion-reduce:transition-none",
                  open && "rotate-180",
                )}
                aria-hidden
              />
            </button>
          </div>
        </div>
      </div>
      <div id={details} hidden={!open}>
        {open ? children : null}
      </div>
    </div>
  );
}
