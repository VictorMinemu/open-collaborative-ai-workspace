"use client";

import type { WorkSession } from "@ocw/contracts";
import { CornerDownRight, CornerUpLeft } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useWorkSessions } from "@/lib/workzone-queries";
import { Markdown } from "./markdown";
import { RUNTIMES } from "./meta";
import { ROW_LINK_RESERVE, ROW_SLOT_STEP_ASIDE, SessionRowActions } from "./session-actions/row-actions";
import { isSettledAway, rowStatusText } from "./sidebar/model";
import { StatusGlyph } from "./sidebar/rows";

/**
 * ADR-0158: a session and the child sessions its agent started, in the session view and on the prompts they send each
 * other. Everything here comes from the list the API already gave this viewer: a session they cannot see is named only
 * as "another session", and its link answers as any other.
 */

const FAMILY_LINK =
  "inline-flex h-7 min-w-0 max-w-64 shrink-0 items-center gap-1.5 rounded-md border bg-background px-2 text-[12px] outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 max-md:h-11";

const childStatus = (s: WorkSession, now: number) => {
  if (s.status === "archived") return "Stopped";
  if (s.status === "failed") return "Failed";
  return isSettledAway(s) ? "Settled" : rowStatusText(s, now).text;
};

/**
 * One line under the header: the parent of a child session, or the children of this one, settled ones last. Nothing for
 * the others. A child has the actions of its sidebar row (ADR-0201): right-click or its ⋯, always shown on touch.
 */
export function SessionFamily({ session }: { session: WorkSession }) {
  const { data } = useWorkSessions();
  const viewerId = useMe({ enabled: false }).data?.user.id ?? null;
  const children = (data ?? [])
    .filter((s) => s.parentSessionId === session.id)
    .sort(
      (a, b) => Number(isSettledAway(a)) - Number(isSettledAway(b)) || a.createdAt.localeCompare(b.createdAt),
    );
  if (!session.parentSessionId && children.length === 0) return null;
  const parent = data?.find((s) => s.id === session.parentSessionId);
  const now = Date.now();
  return (
    <nav
      aria-label={session.parentSessionId ? "Parent session" : "Child sessions"}
      data-testid="session-family"
      className="scrollbar-thin flex min-w-0 shrink-0 items-center gap-1.5 overflow-x-auto px-[12px] pb-2 sm:px-5"
    >
      {session.parentSessionId ? (
        <Link
          href={`/work-zone/${session.parentSessionId}`}
          data-testid="parent-session"
          className={FAMILY_LINK}
        >
          <CornerUpLeft aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">{parent?.title ?? "Parent session"}</span>
        </Link>
      ) : null}
      {children.map((s) => (
        <SessionRowActions
          key={s.id}
          session={s}
          viewerId={viewerId}
          now={now}
          testId="child-session-actions"
          className="shrink-0"
          triggerClassName="flex"
        >
          <Link
            href={`/work-zone/${s.id}`}
            data-testid="child-session"
            data-status={s.status}
            title={`${s.title} · ${RUNTIMES[s.runtime].label}`}
            className={cn(FAMILY_LINK, ROW_LINK_RESERVE)}
          >
            <StatusGlyph s={s} />
            <span className="min-w-0 truncate">{s.title}</span>
            <span className={cn("shrink-0 text-muted-foreground tabular-nums", ROW_SLOT_STEP_ASIDE)}>
              {childStatus(s, now)}
            </span>
          </Link>
        </SessionRowActions>
      ))}
    </nav>
  );
}

/** Who wrote a prompt that came from another session, in place of the person's name. */
export function PromptSource({ id }: { id: string }) {
  const { data } = useWorkSessions();
  const source = data?.find((s) => s.id === id);
  return (
    <Link
      href={`/work-zone/${id}`}
      data-testid="prompt-source"
      className="inline-flex min-w-0 items-center gap-1 rounded-sm outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40"
    >
      <CornerDownRight aria-hidden className="size-3 shrink-0" />
      <span className="shrink-0">From</span>
      <span className="min-w-0 truncate font-medium text-foreground/80">
        {source?.title ?? "another session"}
      </span>
    </Link>
  );
}

/** Longer than this shows folded: a child's report should not push the conversation away. */
const FOLD_AT = 600;

/** A task or an answer another session's agent wrote: formatted, bordered and folded when long. */
export function SourcedBody({ text }: { text: string }) {
  const long = text.length > FOLD_AT;
  const [open, setOpen] = useState(false);
  return (
    <div
      data-testid="sourced-prompt"
      className="w-full min-w-0 max-w-full rounded-xl border px-3.5 py-2.5 text-[14px]"
    >
      <div
        className={
          long && !open
            ? "max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]"
            : undefined
        }
      >
        <Markdown text={text} streaming={false} />
      </div>
      {long ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="mt-1 -ml-2 max-md:h-11"
        >
          {open ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </div>
  );
}
