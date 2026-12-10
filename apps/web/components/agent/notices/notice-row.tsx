"use client";

import type { Notice, NoticeTab } from "@ocw/contracts";
import { Check } from "lucide-react";
import Link from "next/link";
import { useId } from "react";
import { Button } from "@/components/ui/button";
import { noticeHref, useUpdateNotice } from "@/lib/notice-queries";
import { cn } from "@/lib/utils";

/**
 * One notice (07.24 D-05, D-07; UI-SPEC § 6.2): the unseen dot, the title (a link when the notice leads somewhere), the
 * source line, the time and the row's actions.
 */
export function NoticeRow({ notice, tab }: { notice: Notice; tab: NoticeTab }) {
  const titleId = `notice-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const update = useUpdateNotice();
  const href = noticeHref(notice);
  const unseen = notice.state === "open" && notice.seenAt === null;

  return (
    <li>
      <article
        aria-labelledby={titleId}
        data-testid="notice-row"
        data-id={notice.id}
        data-kind={notice.kind}
        data-state={notice.state}
        data-seen={String(!unseen)}
        className="group/notice relative grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 rounded-lg px-3 py-3"
      >
        <span aria-hidden className={cn("mt-1.5 size-2 rounded-full", unseen ? "bg-primary" : null)} />
        <div className="grid min-w-0 gap-0.5">
          <h2 id={titleId} className="text-[14px] leading-5">
            {href ? <Link href={href}>{notice.title}</Link> : notice.title}
          </h2>
          {notice.body ? (
            <p className="whitespace-pre-wrap break-words text-[13px] text-muted-foreground">{notice.body}</p>
          ) : null}
        </div>
        {tab !== "done" ? (
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="notice-done"
            aria-label={`Done: ${notice.title}`}
            className="relative z-10 max-lg:size-11"
            onClick={() => update.mutate({ notice, update: { state: "done" } })}
          >
            <Check />
          </Button>
        ) : null}
      </article>
    </li>
  );
}
