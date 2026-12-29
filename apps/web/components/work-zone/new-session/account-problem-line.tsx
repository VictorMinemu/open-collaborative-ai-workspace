"use client";

import type { AccountSourcePreview, RuntimeId } from "@ocw/contracts";
import { TriangleAlert } from "lucide-react";
import { timeText } from "@/lib/clock";
import { RUNTIMES } from "../meta";

/** The viewer's short time ("15:40"), as the session timeline shows it. */
export const shortTime = (iso: string) =>
  timeText(new Date(iso), [], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/**
 * UI-SPEC § 1.6 (D-11, "only on a problem"): the account line says something only when no shared account is ready for
 * the chosen agent (`source: "none"`). A pool or the device's own login starts normally, so it says nothing; neither
 * does a preview still loading or refused. Words only: there is no account to choose here (07.18 D-15).
 */
export function accountProblemText(
  runtime: RuntimeId,
  source: AccountSourcePreview | undefined,
  formatTime: (iso: string) => string = shortTime,
): string | null {
  if (source?.source !== "none") return null;
  const agent = RUNTIMES[runtime].label;
  return source.resetsAt
    ? `No shared ${agent} account is free right now · resets at ${formatTime(source.resetsAt)}. Try the other agent or wait.`
    : `No shared ${agent} account is free right now. Try the other agent or ask an admin.`;
}

/** The amber line under Visible to, only when `accountProblemText` has something to say. */
export function AccountProblemLine({
  runtime,
  source,
  formatTime,
}: {
  runtime: RuntimeId;
  source: AccountSourcePreview | undefined;
  formatTime?: ((iso: string) => string) | undefined;
}) {
  const text = accountProblemText(runtime, source, formatTime);
  if (!text) return null;
  return (
    <p
      data-testid="new-session-account"
      className="mt-1.5 flex min-w-0 items-start gap-2 rounded-md bg-warning/12 px-3 py-2 text-[13px] text-amber-800 leading-snug dark:text-amber-200"
    >
      <TriangleAlert aria-hidden className="mt-[2px] size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{text}</span>
    </p>
  );
}
