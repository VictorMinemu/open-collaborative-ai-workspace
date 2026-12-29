"use client";
import type { AiGeneration, AiReadSource } from "@ocw/contracts";
import { AppWindow, Ban, BookOpen, Globe, History } from "lucide-react";
import { type ReactElement, useState } from "react";
import { safeUrl } from "@/components/markdown/safe-url";
import { Button } from "@/components/ui/button";
import { sourceLinks } from "@/lib/ai-tools";
import { cn, formatDate } from "@/lib/utils";

const chipClass =
  "relative inline-flex h-6 max-w-[14rem] items-center gap-1 rounded-full border bg-background px-2.5 text-[12px] text-foreground/80 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 max-lg:after:absolute max-lg:after:inset-x-0 max-lg:after:-inset-y-2.5 motion-reduce:transition-none";
const labelClass = "mr-0.5 inline-flex items-center gap-1 text-[12px] text-muted-foreground";
const groupClass = "flex flex-wrap items-center gap-1.5 max-lg:gap-y-5";

const normalize = (domain: string) => domain.toLowerCase().replace(/^www\./u, "");

const VISIBLE = 8;
function Chips({ links, group }: { links: ReactElement[]; group: string }) {
  const [open, setOpen] = useState(false);
  const extra = links.length - VISIBLE;
  return (
    <>
      {open ? links : links.slice(0, VISIBLE)}
      {extra > 0 && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 rounded-full px-2.5 text-xs max-lg:h-11 max-lg:min-w-11"
          aria-expanded={open}
          aria-label={open ? `Show fewer ${group} sources` : `Show ${extra} more ${group} sources`}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : `+${extra}`}
        </Button>
      )}
    </>
  );
}

function ReadChip({ source }: { source: AiReadSource }) {
  const { domain, href, outcome, archivedAt } = source;
  const {
    icon: Icon,
    word,
    hint,
  } = {
    read: { icon: null, word: "", hint: domain },
    archived: {
      icon: History,
      word: "archived",
      hint: archivedAt
        ? `Read from an archived copy of ${formatDate(archivedAt)}.`
        : "Read from an archived copy.",
    },
    blocked: { icon: Ban, word: "blocked", hint: "The site blocked Tandem's reader." },
    needs_browser: {
      icon: AppWindow,
      word: "needs a browser",
      hint: "This page only works in a browser. AI chats don't have one.",
    },
    failed: { icon: Ban, word: "couldn't open", hint: "Tandem couldn't open this page." },
  }[outcome];
  return (
    <a
      href={safeUrl(href)}
      target="_blank"
      rel="noopener noreferrer nofollow"
      data-testid="ai-read-chip"
      data-outcome={outcome}
      aria-label={`${domain}, ${word || "read"}`}
      title={hint}
      className={cn(
        chipClass,
        outcome !== "read" && outcome !== "archived" && "border-dashed text-muted-foreground",
      )}
    >
      <span className="truncate" title={domain}>
        {domain}
      </span>
      {Icon && (
        <>
          <span className="shrink-0"> · {word}</span>
          <Icon aria-hidden className="size-3 shrink-0" />
        </>
      )}
    </a>
  );
}

export function SourcesGroups({
  text,
  sourceDomains,
  readSources,
}: Pick<AiGeneration, "sourceDomains" | "readSources"> & { text: string }) {
  const reads = new Set(readSources?.map((r) => normalize(r.domain)));
  const searched = sourceLinks(
    text,
    sourceDomains.filter((domain) => !reads.has(normalize(domain))),
  );
  if (!reads.size && !searched.length) return null;
  if (!readSources)
    return (
      <div data-testid="ai-sources" className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <span className={labelClass}>
          <Globe aria-hidden className="size-3.5" />
          Sources
        </span>
        {searched.map((s) => {
          const href = safeUrl(s.href);
          return (
            <a
              key={s.domain}
              href={href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              data-testid="ai-source-chip"
              title={href}
              className="inline-flex h-6 max-w-[14rem] items-center truncate rounded-full border bg-background px-2.5 text-[12px] text-foreground/80 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30"
            >
              {s.domain}
            </a>
          );
        })}
      </div>
    );
  const links = searched.map((s) => (
    <a
      key={s.domain}
      href={safeUrl(s.href)}
      target="_blank"
      rel="noopener noreferrer nofollow"
      data-testid="ai-source-chip"
      title={s.domain}
      className={chipClass}
    >
      <span className="truncate">{s.domain}</span>
    </a>
  ));

  return (
    <div data-testid="ai-sources" className="grid min-w-0 gap-1.5 pt-0.5 max-lg:gap-5 max-lg:py-2.5">
      {reads.size > 0 && (
        <div className={groupClass} data-testid="ai-sources-read">
          <span className={labelClass}>
            <BookOpen aria-hidden className="size-3.5" />
            Read
          </span>
          <Chips group="read" links={readSources.map((s) => <ReadChip key={s.href} source={s} />)} />
        </div>
      )}
      {searched.length > 0 && (
        <div className={groupClass} data-testid="ai-sources-searched">
          <span className={labelClass}>
            <Globe aria-hidden className="size-3.5" />
            Searched
          </span>
          <Chips group="searched" links={links} />
        </div>
      )}
    </div>
  );
}
