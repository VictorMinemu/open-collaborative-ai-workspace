"use client";

import { UserAvatar } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";

/**
 * Whose session this is (07.13.1.1, D-02): the session's owner (`createdBy`, moved by Assign to me), one line of the
 * session's details behind the header's ⋯. Names are plain text through React (T-07.13.1.1-06-02).
 */

/** An owner the directory no longer knows (they left the organization). */
export const FORMER_MEMBER = "a former member";

type OwnerProps = {
  ownerId: string;
  /** The owner's display name; null when they left the organization. */
  name: string | null;
  avatarUrl: string | null | undefined;
  className?: string;
};

/** The owner's avatar and full name, truncated. */
export function OwnerLine({ ownerId, name, avatarUrl, className }: OwnerProps) {
  const full = name ?? FORMER_MEMBER;
  return (
    <span
      data-testid="session-owner"
      title={full}
      className={cn("flex min-w-0 items-center gap-1.5", className)}
    >
      <UserAvatar name={full} src={avatarUrl} seed={ownerId} className="size-4 [&_span]:text-[7.5px]" />
      <span className="truncate">{full}</span>
    </span>
  );
}

/**
 * The participants shown as "not here": everyone who prompted the session, minus the viewer, anyone watching right now
 * and the owner (the owner line already shows them).
 */
export function absentParticipants(
  participants: ReadonlyMap<string, string>,
  here: ReadonlySet<string>,
  viewerId: string | null | undefined,
  ownerId: string,
): Array<[string, string]> {
  return [...participants.entries()].filter(([uid]) => uid !== viewerId && uid !== ownerId && !here.has(uid));
}
