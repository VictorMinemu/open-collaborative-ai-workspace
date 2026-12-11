import { isApiError } from "@/lib/api";

/**
 * What the file dialogs share (07.25-12, UI-SPEC § 11.5–11.9): the 400 ms idle before a live error shows, the 44 px
 * controls below 1024, and how a rejected action becomes the inline sentence.
 */

/** A live error shows after the first blur or this long without typing (the memory dialogs' rhythm). */
export const LIVE_DELAY = 400;

/** 44 px controls below 1024 (UI-SPEC "Touch"). */
export const TOUCH = "max-lg:h-11";

/** Text fields: 16 px below 1024 so phones never zoom, 44 px tall. */
export const FIELD = "max-lg:h-11 max-lg:text-base";

export const OFFLINE = "You're offline. Try again when you're back online.";

/**
 * The sentence for a rejected dialog action. The runner (plan 22) rejects with a plain `Error` whose message is the
 * root's own sentence ("A file with this name is already in reports."); anything else (a raw API error, a non-Error)
 * shows the dialog's fallback, so an API code or message is never shown. A network failure says the offline sentence.
 */
export function rejectionText(err: unknown, fallback: string): string {
  if (isApiError(err)) return err.isNetwork ? OFFLINE : fallback;
  if (err instanceof Error && err.message.trim().length > 0) return err.message;
  return fallback;
}

/** A refusal shown in the dialog, announced as it appears. */
export function InlineError({ message, testId }: { message: string | null; testId?: string }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      data-testid={testId}
      className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm"
    >
      {message}
    </p>
  );
}
