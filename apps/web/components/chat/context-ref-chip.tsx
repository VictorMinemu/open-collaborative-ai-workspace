import type { MessageContextRefView } from "@ocw/contracts";
import { MessageCircleQuestionMark } from "lucide-react";
import Link from "next/link";

export function ContextRefChip({ item }: { item: MessageContextRefView }) {
  const { readable, kind, href, label } = item;
  const available = readable && !!href && !!label;
  const common = {
    "data-testid": "context-ref-chip",
    "data-kind": kind,
    "data-readable": available,
    className:
      "inline-flex min-h-7 min-w-0 max-w-full items-center gap-1 rounded-md border bg-muted/40 px-2 text-[12px] text-muted-foreground max-lg:min-h-11",
  };
  if (!available)
    return (
      <span {...common}>
        <MessageCircleQuestionMark className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 whitespace-normal py-1 [overflow-wrap:anywhere]">
          {kind === "work_session" ? "About a session you can't open" : "About a conversation you can't open"}
        </span>
      </span>
    );
  const about =
    kind === "work_session"
      ? `«${label}» · Work Zone`
      : kind === "thread"
        ? label.replace(/^Thread in /u, "a thread in ")
        : label.replace(/^Chat with /u, "your chat with ");
  return (
    <Link
      {...common}
      href={href}
      aria-label={`Open ${label}, what this question is about`}
      className={
        common.className +
        " hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      }
    >
      <MessageCircleQuestionMark aria-hidden className="size-3 shrink-0" />
      <span className="min-w-0 truncate">About {about}</span>
    </Link>
  );
}
