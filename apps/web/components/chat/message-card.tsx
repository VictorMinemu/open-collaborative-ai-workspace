"use client";

import type { Message, MessageResearch } from "@ocw/contracts";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { BotActivity, stepViewerOf } from "@/components/browser/bot-activity";
import { Markdown as SharedMarkdown } from "@/components/markdown/markdown";
import { PartialBanner } from "@/components/research/partial-banner";
import { ReportSources } from "@/components/research/report-sources";
import { ResearchReportHeader } from "@/components/research/research-report-header";
import { useResearchCitations } from "@/components/research/use-research-citations";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { clockFormat } from "@/lib/clock";
import { cn } from "@/lib/utils";
import { Markdown } from "./markdown";
import { BotBadge, PrincipalAvatar } from "./principal-avatar";
import { QuotePreview } from "./quote-preview";

const stampFmt = clockFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const fullFmt = clockFormat("en", { dateStyle: "full", timeStyle: "short" });

/**
 * A message shown outside its conversation (pinned sheet, Saved): author, time, the body through the shared
 * renderer (long bodies clipped), an optional context line above and actions below.
 */
export function MessageCard({
  message,
  jumpToSource,
  context,
  actions,
  className,
  testId,
}: {
  message: Message;
  jumpToSource?: (id: string) => void;
  /** A line above the author (e.g. "#general" or "Pinned by Sam"). */
  context?: ReactNode;
  actions?: ReactNode;
  className?: string;
  testId?: string;
}) {
  const author = message.author ?? {
    kind: message.authorKind,
    id: message.authorId,
    displayName: "Unknown",
    avatarUrl: null,
  };
  return (
    <article
      data-testid={testId}
      data-message-id={message.id}
      className={cn("rounded-xl border bg-card px-3.5 py-3 shadow-xs", className)}
    >
      {context ? <div className="mb-2 truncate text-muted-foreground text-xs">{context}</div> : null}
      <div className="flex gap-2.5">
        <PrincipalAvatar
          kind={author.kind}
          name={author.displayName}
          avatarUrl={author.avatarUrl}
          seed={author.id}
          className="mt-0.5 size-8"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="truncate font-semibold text-sm">{author.displayName}</span>
            {author.kind === "agent" ? <BotBadge className="relative -top-px self-center" /> : null}
            <Tooltip content={fullFmt.format(new Date(message.createdAt))}>
              <time
                dateTime={message.createdAt}
                className="shrink-0 text-muted-foreground text-xs tabular-nums"
              >
                {stampFmt.format(new Date(message.createdAt))}
              </time>
            </Tooltip>
          </div>
          {/* 07.8-20 (R2): a bot reply keeps its sandbox and browser activity here too, collapsed. */}
          {!message.deletedAt && message.quote ? (
            <QuotePreview quote={message.quote} onJump={jumpToSource} />
          ) : null}
          {!message.deletedAt && message.activity ? (
            <BotActivity activity={message.activity} viewer={stepViewerOf(message.activity, null)} />
          ) : null}
          {message.deletedAt ? (
            <p className="text-muted-foreground text-sm italic">This message was deleted.</p>
          ) : message.research && author.kind === "agent" ? (
            <ResearchReport
              messageId={message.id}
              body={message.body}
              research={message.research}
              agentName={author.displayName}
            />
          ) : (
            <div className="max-h-44 overflow-hidden text-[14px]">
              <Markdown body={message.body} />
            </div>
          )}
        </div>
      </div>
      {actions ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">{actions}</div>
      ) : null}
    </article>
  );
}

/** The live row and the pinned/saved card share the same server-authored report. */
export function ResearchReport({
  messageId,
  body,
  research,
  agentName,
}: {
  messageId: string;
  body: string;
  research: MessageResearch;
  agentName: string;
}) {
  const report = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const [fullHeight, setFullHeight] = useState<number | null>(null);
  const citations = useResearchCitations(messageId, research.sources, report, setExpanded);
  useEffect(() => {
    const content = report.current;
    if (!content) return;
    // Observe the natural height, including wrapped links, independent of the outer clamp.
    const measure = () => {
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const height = content.offsetHeight;
      setFullHeight(height > 40 * rem ? height : null);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  // Replace only the final Sources section. A closing fence after that heading means it was an example.
  const last = [...body.matchAll(/^ {0,3}(?:#{1,2}[ \t]+[^\r\n]*|`{3,}|~{3,})/gm)].at(-1);
  const text = last?.[0].trim() === "## Sources" ? body.slice(0, last.index).trimEnd() : body;
  return (
    <section
      data-research-report={messageId}
      tabIndex={-1}
      aria-label="Research report"
      className="grid min-w-0 gap-2 pt-1 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <ResearchReportHeader research={research} agentName={agentName} />
      <PartialBanner partial={research.partial} />
      <div
        id={bodyId}
        className={cn(
          "relative min-w-0 overflow-clip transition-[max-height] duration-150 motion-reduce:transition-none",
          !expanded && "max-h-[40rem]",
        )}
        style={expanded && fullHeight ? { maxHeight: fullHeight } : undefined}
        onFocusCapture={(event) => {
          // Never let a keyboard user tab to a link or citation below the fade.
          if (
            !expanded &&
            fullHeight &&
            event.target.getBoundingClientRect().bottom >
              event.currentTarget.getBoundingClientRect().bottom - 40
          ) {
            setExpanded(true);
          }
        }}
      >
        <div ref={report} className="grid min-w-0 gap-3">
          <SharedMarkdown text={text} variant="chat" citations={citations} evidence />
          <ReportSources research={research} messageId={messageId} agentName={agentName} />
        </div>
        {!expanded && fullHeight && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background to-transparent"
          />
        )}
      </div>
      {fullHeight && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="research-expand"
          aria-expanded={expanded}
          aria-controls={bodyId}
          className="justify-self-start max-lg:h-11 max-sm:w-full"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Show full report"}
        </Button>
      )}
    </section>
  );
}
