"use client";
import { EvidenceLink, type EvidenceView, Id } from "@ocw/contracts";
import Link from "next/link";
import { filesPath } from "@/lib/file-refs";
import { permalinkPath } from "@/lib/permalink";
import { followUpsPath } from "../model";

export const evidenceClass =
  "inline-flex min-h-11 max-w-full items-center break-words text-sm underline underline-offset-4 [overflow-wrap:anywhere] focus-visible:ring-2 lg:min-h-7";
export function evidenceHref(input: EvidenceLink, agentId: string): string | null {
  const parsed = EvidenceLink.safeParse(input);
  if (!parsed.success || !Id.safeParse(agentId).success) return null;
  const link = parsed.data;
  switch (link.kind) {
    case "message":
      return permalinkPath(
        { id: link.conversationId, kind: link.conversationKind },
        link.messageId,
        link.threadRootId,
      );
    case "follow_up":
      return followUpsPath(link.agentId, link.id);
    case "automation":
      return `/bots/automations?edit=${encodeURIComponent(link.id)}&tab=runs`;
    case "file":
      return filesPath(agentId, link.root, link.id);
    case "web":
      return null;
  }
}

/** A quotation was matched against the recorded read. Never navigate to
 * a model-supplied URL or repeat an external fetch from the viewer. */
export function EvidenceLinks({ agentId, evidence }: { agentId: string; evidence: readonly EvidenceView[] }) {
  if (!evidence.length) return <span className="text-muted-foreground text-sm">Evidence unavailable</span>;
  return (
    <ul className="grid min-w-0 gap-1">
      {evidence.map(({ label, link }) => {
        const href = evidenceHref(link, agentId);
        return (
          <li
            key={href ?? (link.kind === "web" ? link.id + link.sourceId : label)}
            className="min-w-0 [overflow-wrap:anywhere]"
          >
            {href ? (
              <Link className={evidenceClass} prefetch={false} href={href}>
                {label}
              </Link>
            ) : link.kind === "web" && EvidenceLink.safeParse(link).success ? (
              <details>
                <summary className="min-h-11 cursor-pointer py-2 text-sm underline underline-offset-4">
                  {label} · {link.sourceId}
                </summary>
                <blockquote className="border-l-2 pl-3 text-sm">{link.quote}</blockquote>
              </details>
            ) : (
              <span>Evidence unavailable</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
