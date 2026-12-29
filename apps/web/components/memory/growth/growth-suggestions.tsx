"use client";
import type { GrowthRunDetail, GrowthSuggestionState } from "@ocw/contracts";
import Link from "next/link";
import { cronText } from "@/lib/clock";

type Item = GrowthRunDetail["suggestions"][number];
const outcome: Record<GrowthSuggestionState, string> = {
  pending: "Pending",
  applied: "Applied",
  declined: "Declined",
  expired: "Expired",
  stale: "Out of date",
  incomplete: "Comparison incomplete",
};
const activity = {
  style: "How to talk to you",
  memory: "Team memory change",
  skill: "Personal skill",
  automation: "Scheduled message",
  improvement: "Skill comparison",
};

function destination(item: Item) {
  if (item.state !== "pending") return null;
  if (item.action === "improvement" && item.skillId)
    return { url: `/skills/${item.skillId}?improvement=${item.id}`, label: "Compare versions" };
  if (!item.approvalId) return null;
  if (item.action === "memory")
    return { url: `/memory/proposals/${item.approvalId}`, label: "Review proposal" };
  if (!item.messageId || !item.conversationId) return null;
  const label =
    item.action === "style"
      ? "Review profile"
      : item.action === "automation"
        ? "Review schedule"
        : "Review skill";
  return { url: `/agent/c/${item.conversationId}?m=${item.messageId}`, label };
}

export function GrowthSuggestions({ items }: { items: Item[] }) {
  return items.map((item) => {
    const link = destination(item);
    if (item.state === "pending" && !link) return null;
    const pattern = item.action === "skill" || item.action === "automation";
    return (
      <section
        key={item.id}
        className="space-y-1 rounded-md border bg-background p-3 text-sm [overflow-wrap:anywhere]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-medium">{activity[item.action]}</h4>
          <span className="text-muted-foreground text-xs">{outcome[item.state]}</span>
        </div>
        {link && (
          <>
            {item.action === "style" && <p>From your own sent messages</p>}
            {pattern && item.name && <p>{item.name}</p>}
            {pattern && item.observations >= 3 && (
              <p className="text-muted-foreground text-xs">Seen in {item.observations} messages</p>
            )}
            {item.action === "automation" && item.schedule && (
              <>
                <p>
                  {cronText(item.schedule.cron)} · {item.schedule.timeZone}
                  {item.schedule.endsOn ? ` · Until ${item.schedule.endsOn}` : ""}
                </p>
                <p className="text-muted-foreground text-xs">
                  Delivered to your private chat. The schedule starts only after approval.
                </p>
              </>
            )}
            <Link
              prefetch={false}
              href={link.url}
              className="inline-flex items-center rounded-sm text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
            >
              {link.label}
            </Link>
          </>
        )}
      </section>
    );
  });
}
