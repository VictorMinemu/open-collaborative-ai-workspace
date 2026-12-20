"use client";

import { UserRound } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { browserLocale, useOnboardingAction, useOnboardingPending } from "@/lib/onboarding-queries";

/** The interview strips' shared words and classes (UI-SPEC § 1.2, § 1.3, § 9). */
export const OFFLINE_TEXT = "You're offline. Try again when you're back online.";
export const STRIP_FRAME =
  "flex min-h-9 min-w-0 flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-1.5 text-[13px] max-lg:min-h-11";
/** `Button size="xs"` of the UI-SPEC: the app's Button has no xs size, so sm at the xs height (44 px below 1024). */
export const STRIP_BUTTON = "h-7 px-2.5 text-xs max-lg:h-11";

/** The failure's toast: the offline sentence when the API could not be reached, else the act's own sentence. */
export const failureText = (err: unknown, sentence: string) =>
  isApiError(err) && err.isNetwork ? OFFLINE_TEXT : sentence;

/**
 * 07.26 (D-01, D-60, UI-SPEC § 1.2): the one-time offer above the composer of an existing agent's first chat. Start
 * starts the interview (the answer turns the strip into the running one), Not now declines it for good (`/profile`
 * still starts it). `onSettled` runs after a successful act so the composer takes the focus (plan 31). The strip
 * names no agent: fixed words, never wrapped by a long name.
 */
export function InterviewOffer({ agentId, onSettled }: { agentId: string; onSettled?: () => void }) {
  const act = useOnboardingAction(agentId);
  const pending = useOnboardingPending(agentId);
  const busy = pending !== null || act.isPending;
  const starting = pending === "start" || (act.isPending && act.variables?.action === "start");

  const start = async () => {
    const locale = browserLocale();
    try {
      await act.mutateAsync({ action: "start", ...(locale ? { locale } : {}) });
      onSettled?.();
    } catch (err) {
      toast.error(failureText(err, "Couldn't start the interview. Try again."));
    }
  };

  const decline = async () => {
    try {
      await act.mutateAsync({ action: "decline" });
      toast("Okay. Type /profile any time to start it.");
      onSettled?.();
    } catch (err) {
      toast.error(failureText(err, "Couldn't save that. Try again."));
    }
  };

  return (
    <div data-testid="interview-offer" role="region" aria-label="Interview offer" className={STRIP_FRAME}>
      <UserRound aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1">
        <span className="font-semibold">Let me get to know you</span>
        <span aria-hidden className="text-muted-foreground text-xs max-sm:hidden">
          {" · "}
        </span>
        <span className="text-muted-foreground text-xs max-sm:block">
          A few questions, then a profile only you see.
        </span>
      </p>
      <div className="flex max-w-full flex-wrap items-center gap-1">
        <Button
          size="sm"
          className={STRIP_BUTTON}
          disabled={busy}
          onClick={() => void start()}
          data-testid="interview-start"
        >
          {starting ? (
            <>
              <Spinner className="size-3.5" />
              Starting…
            </>
          ) : (
            "Start"
          )}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className={STRIP_BUTTON}
          disabled={busy}
          onClick={() => void decline()}
          data-testid="interview-not-now"
        >
          Not now
        </Button>
      </div>
    </div>
  );
}
