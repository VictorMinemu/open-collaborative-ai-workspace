"use client";

import type { WorkCheckoutConflict, WorkCheckoutDecision } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { FolderGit2, GitBranch, RotateCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { signedInMe, useMe } from "@/lib/queries";
import { authorizedCheckout, checkoutViewer, decideCheckout, useWorkSession } from "@/lib/workzone-queries";

type Choice = WorkCheckoutDecision["choice"];
const touch = "min-h-11 h-auto whitespace-normal motion-reduce:transition-none sm:min-h-9";

/** The server's closed list is the only source of actions. No owner, path or other session is named here. */
export function CheckoutChoice({
  offer,
  pending,
  onChoose,
  onWait,
  message,
}: {
  offer: WorkCheckoutConflict;
  pending: boolean;
  onChoose: (choice: Choice) => void;
  onWait?: (() => void) | undefined;
  message?: string | undefined;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const modal = !!onWait;
  useEffect(() => {
    if (modal) heading.current?.focus();
  }, [modal]);
  const copy = offer.choices.some((c) => c === "copy");
  return (
    <section
      aria-labelledby={id}
      aria-busy={pending}
      data-testid="checkout-choice"
      className="grid min-w-0 gap-3 rounded-xl border bg-card p-3 text-card-foreground shadow-xs sm:p-4"
    >
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/60 text-muted-foreground">
          <FolderGit2 aria-hidden className="size-5" />
        </div>
        <div className="grid min-w-0 gap-1">
          <h3
            tabIndex={-1}
            ref={heading}
            id={id}
            className="rounded-sm font-semibold text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            This folder is in use
          </h3>
          <p className="text-pretty text-muted-foreground text-sm leading-snug">
            {copy
              ? "Start from the latest commit in a separate copy, or wait and retry here."
              : "Wait until the folder is free, then retry here."}{" "}
            Your queued work stays in this session.
          </p>
        </div>
      </div>
      {message ? (
        <p role="status" className="text-sm leading-snug">
          {message}
        </p>
      ) : null}
      <div className="grid min-w-0 grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
        {copy ? (
          <Button
            className={`col-span-2 ${touch}`}
            type="button"
            disabled={pending}
            onClick={() => onChoose("copy")}
          >
            <GitBranch aria-hidden />
            Work in a separate copy
          </Button>
        ) : null}
        <Button
          type="button"
          variant={copy ? "outline" : "default"}
          className={touch}
          disabled={pending}
          onClick={() => onChoose("retry")}
        >
          <RotateCw aria-hidden />
          Retry
        </Button>
        {onWait ? (
          <Button type="button" variant="outline" className={touch} disabled={pending} onClick={onWait}>
            Wait in session
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          className={`${onWait ? "col-span-2 sm:ml-auto" : ""} ${touch}`}
          disabled={pending}
          onClick={() => onChoose("cancel")}
        >
          Cancel request
        </Button>
      </div>
    </section>
  );
}

type Response = Awaited<ReturnType<typeof decideCheckout>>;
type DecisionProps = {
  id: string;
  onCancel: () => void;
  onOpen?: () => void;
};

/** The same decision can surface at creation or after the daemon refuses a start. */
export function CheckoutActions({
  id,
  query,
  onOpen,
  onCancel,
}: DecisionProps & { query: ReturnType<typeof useWorkSession> }) {
  const qc = useQueryClient();
  const viewer = checkoutViewer(signedInMe(useMe({ enabled: false })));
  const [response, setResponse] = useState<Response | null>(null);
  const mounted = useRef(false);
  const active = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const denied = response === "denied" || [401, 403, 404].some((status) => isApiError(query.error, status));
  const offer = authorizedCheckout(query.data, id, viewer);
  const pending = response === "pending";
  async function choose(choice: Choice) {
    if (active.current || !offer || query.isFetching || query.isError || denied) return;
    active.current = true;
    setResponse("pending");
    try {
      const result = await decideCheckout(qc, id, { choice, attemptId: offer.attemptId });
      if (!mounted.current) return;
      if (result === "cancelled") onCancel();
      if (result === "accepted") onOpen?.();
      setResponse(result === "pending" ? "waiting" : result);
    } finally {
      active.current = false;
    }
  }
  if (denied)
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        This checkout choice is no longer available.
      </p>
    );
  if (query.isError || response === "unknown")
    return (
      <div role="status" className="grid gap-2 text-sm">
        We couldn’t check your request. Your work is saved in this session.
        <Button
          type="button"
          variant="outline"
          disabled={query.isFetching}
          className={touch}
          onClick={() => {
            setResponse(null);
            void query.refetch();
          }}
        >
          Check status
        </Button>
      </div>
    );
  if (!offer) {
    if (!onOpen) return null;
    if (pending || query.isFetching)
      return (
        <p role="status" className="text-sm text-muted-foreground">
          Checking your request…
        </p>
      );
    return (
      <div className="grid gap-3">
        <p role="status" className="text-sm">
          Your request is saved. Open the session to see its current status.
        </p>
        <Button type="button" className={touch} onClick={onOpen}>
          Open session
        </Button>
      </div>
    );
  }
  return (
    <CheckoutChoice
      offer={offer}
      pending={pending || query.isFetching}
      onChoose={choose}
      onWait={onOpen}
      message={
        pending
          ? "Checking your request…"
          : response === "waiting"
            ? "The request is still waiting. Check the available options and try again."
            : undefined
      }
    />
  );
}

/** Read the caller's authorized detail after uploading the first prompt, just as a reopened session would. */
export function InitialCheckoutChoice(props: DecisionProps & { onOpen: () => void }) {
  const query = useWorkSession(props.id);
  return <CheckoutActions {...props} query={query} />;
}
