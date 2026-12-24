"use client";

import { NOTICE_KINDS, type Notice, type NoticeKind, type NoticeTab } from "@ocw/contracts";
import { AlarmClock, ArrowUpRight, BellOff, Ellipsis, Eye } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useMuteNoticeKind, useUpdateNotice } from "@/lib/notice-queries";
import { cn } from "@/lib/utils";

/** Desktop: the row's own icons sit at 1024 and up (UI-SPEC § 6.2); below, they move into More. */
export const WIDE_ROW_QUERY = "(min-width: 1024px)";

/**
 * Why a kind can't be muted, in the words the menu shows under Mute (UI-SPEC § 6.4, N3: the answer, not the rule); null
 * for every kind `NOTICE_KINDS` marks mutable.
 */
export function muteReasonOf(kind: NoticeKind): string | null {
  if (NOTICE_KINDS[kind].mutable) return null;
  switch (kind) {
    case "system.account_needs_sign_in":
    case "system.setup_token_expiring":
      return "Security notices can't be muted.";
    case "reminder":
      return "You set this reminder. Cancel it in Tools → Jobs instead.";
    case "digest.daily":
      return "Turn the daily summary off in Notice settings.";
    default:
      // `follow_up.due` (reserved, E7): nothing produces it yet.
      return "Follow-ups can't be muted.";
  }
}

/**
 * A notice's More menu (07.24 D-07; UI-SPEC § 6.2, § 6.4), on Open and Snoozed rows. Below 1024, where the row shows
 * only Done and More: Open (when the notice leads somewhere; follows it and marks it seen), Mark as seen / Mark as new
 * (Open tab), Snooze… (`onSnooze` opens the snooze sheet), then Mute. From 1024 the row has its own icons, so the menu
 * holds Mute, and Mark as new for a seen notice (the row's eye icon only marks seen). Mute is always listed: for a kind
 * that can't be muted it stays focusable but `aria-disabled`, with its reason as a described second line; the server
 * refuses such a kind anyway (409 `notice_kind_not_mutable`).
 */
export function NoticeRowMenu({
  notice,
  tab,
  href = null,
  onSnooze,
  className,
}: {
  notice: Notice;
  tab: NoticeTab;
  href?: string | null;
  onSnooze?: () => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const wide = useMediaQuery(WIDE_ROW_QUERY, true);
  const router = useRouter();
  const update = useUpdateNotice();
  const mute = useMuteNoticeKind();

  const unseen = notice.state === "open" && notice.seenAt === null;
  const kind = NOTICE_KINDS[notice.kind];
  const reason = muteReasonOf(notice.kind);

  const top: ReactNode[] = [];
  if (!wide && href) {
    top.push(
      <AiChatMenuItem
        key="open"
        icon={<ArrowUpRight />}
        testId="notice-open"
        onSelect={() => {
          if (unseen) update.mutate({ notice, update: { state: "seen" } });
          router.push(href);
        }}
      >
        Open
      </AiChatMenuItem>,
    );
  }
  if (tab === "open" && (!wide || !unseen)) {
    top.push(
      <AiChatMenuItem
        key="seen"
        icon={<Eye />}
        testId="notice-seen"
        onSelect={() => update.mutate({ notice, update: { state: unseen ? "seen" : "open" } })}
      >
        {unseen ? "Mark as seen" : "Mark as new"}
      </AiChatMenuItem>,
    );
  }
  if (!wide && onSnooze) {
    top.push(
      <AiChatMenuItem key="snooze" icon={<AlarmClock />} testId="notice-snooze" onSelect={onSnooze}>
        Snooze…
      </AiChatMenuItem>,
    );
  }

  return (
    <AiChatMenu
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          title="More"
          data-testid="notice-more"
          aria-label={`More for ${notice.title}`}
          className={cn("max-lg:size-11", className)}
        >
          <Ellipsis />
        </Button>
      }
      title={notice.title}
      open={open}
      onOpenChange={setOpen}
      testId="notice-row-menu"
    >
      {top}
      {top.length > 0 ? <AiChatMenuSeparator /> : null}
      <AiChatMenuItem
        icon={<BellOff />}
        testId="notice-mute"
        disabled={reason !== null}
        description={reason}
        onSelect={() => {
          if (reason === null) mute.mutate(notice.kind);
        }}
      >
        {`Mute “${kind.label}” notices`}
      </AiChatMenuItem>
    </AiChatMenu>
  );
}
