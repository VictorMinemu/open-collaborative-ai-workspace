import {
  type CardHit,
  type FileHit,
  type MemoryHit,
  type SharedSearchHit,
  splitSnippet,
} from "@ocw/contracts";
import { Brain, type LucideIcon, SquareKanban } from "lucide-react";
import Link from "next/link";
import type { HTMLAttributes, ReactNode } from "react";
import { attachmentTypeIcon } from "@/components/chat/attachments/file-card";
import { middleEllipsis } from "@/components/chat/attachments/files";
import { hitPath } from "@/lib/search-model";
import { cn, formatDate, relativeTime } from "@/lib/utils";
import { Snippet } from "./snippet";

type Presentation =
  | { size: "page" }
  | { size: "palette"; best?: boolean; option: HTMLAttributes<HTMLDivElement> };

type RowProps = Presentation & {
  id: string;
  kind: string;
  icon: LucideIcon;
  href: string | null;
  title: string;
  fullPath?: string;
  titleNode: ReactNode;
  meta: string;
  timestamp: string;
  snippet?: string;
};

const unmark = (text: string) =>
  splitSnippet(text)
    .map((run) => run.text)
    .join("");

function HitRow(props: RowProps) {
  const { id, kind, icon: Icon, href, title, titleNode, meta, timestamp, snippet } = props;
  if (!href) return null;
  const line =
    props.size === "palette" && props.best
      ? `${kind.charAt(0).toUpperCase()}${kind.slice(1)} · ${meta}`
      : meta;
  const label = `${title} · ${line}`;
  const body = (
    <>
      <span
        className={cn(
          "mt-0.5 flex shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground",
          props.size === "palette" ? "size-7" : "size-8",
        )}
      >
        <Icon className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-sm" title={props.fullPath ?? title}>
          {titleNode}
        </span>
        <span className="block truncate text-muted-foreground text-xs" title={formatDate(timestamp)}>
          {line}
        </span>
        {snippet && <Snippet className="mt-0.5 line-clamp-2 text-[13.5px] leading-snug" text={snippet} />}
      </span>
    </>
  );
  if (props.size === "palette")
    return (
      <div
        {...props.option}
        role="option"
        tabIndex={-1}
        aria-selected={props.option["aria-selected"] ?? false}
        data-testid="search-result"
        data-kind={kind}
        data-id={id}
        aria-label={snippet ? `${label} · ${unmark(snippet)}` : label}
        className={cn(props.option.className, snippet ? "max-md:min-h-[72px]" : "max-md:min-h-14")}
      >
        {body}
      </div>
    );
  return (
    <Link
      data-testid="search-page-hit"
      data-kind={kind}
      data-id={id}
      aria-label={label}
      href={href}
      className="flex min-h-16 items-start gap-3 px-3.5 py-3 outline-none hover:bg-accent/50 focus-visible:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      {body}
    </Link>
  );
}

export function CardHitRow({ hit, ...view }: Presentation & { hit: CardHit }) {
  return (
    <HitRow
      {...view}
      kind="card"
      icon={SquareKanban}
      id={hit.id}
      href={hitPath({ kind: "card", hit })}
      timestamp={hit.createdAt}
      title={unmark(hit.title)}
      titleNode={<Snippet text={hit.title} />}
      meta={[`#${hit.boardName}`, hit.column, relativeTime(hit.createdAt)].filter(Boolean).join(" · ")}
      snippet={hit.snippet}
    />
  );
}

export function FileHitRow({ hit, ...view }: Presentation & { hit: FileHit }) {
  const where = hit.source === "saved" ? "Saved files" : hit.conversation?.label;
  return (
    <HitRow
      {...view}
      kind="file"
      id={hit.id}
      icon={attachmentTypeIcon(hit.type, hit.name)}
      href={hitPath({ kind: "file", hit })}
      timestamp={hit.createdAt}
      title={hit.name}
      titleNode={middleEllipsis(hit.name)}
      meta={[where, hit.type, relativeTime(hit.createdAt)].filter(Boolean).join(" · ")}
      snippet={hit.snippet}
    />
  );
}

export function SharedHitRow({ hit, ...view }: Presentation & { hit: SharedSearchHit }) {
  return (
    <HitRow
      {...view}
      kind="shared"
      id={hit.ref.itemId}
      icon={attachmentTypeIcon(hit.type, hit.name)}
      href={hitPath({ kind: "shared", hit })}
      timestamp={hit.updatedAt}
      title={hit.name}
      titleNode={middleEllipsis(hit.name)}
      meta={["Shared with me", hit.type, relativeTime(hit.updatedAt)].join(" · ")}
      snippet={hit.snippet}
    />
  );
}

export function MemoryHitRow({ hit, ...view }: Presentation & { hit: MemoryHit }) {
  const index = hit.path.lastIndexOf("/") + 1;
  const file = hit.path.slice(index);
  const folder = hit.path.slice(0, index);
  return (
    <HitRow
      {...view}
      kind="memory"
      id={`${hit.scopeId}/${hit.path}`}
      icon={Brain}
      href={hitPath({ kind: "memory", hit })}
      timestamp={hit.updatedAt}
      title={file}
      fullPath={hit.path}
      titleNode={file}
      meta={[hit.scopeLabel, folder, `updated ${relativeTime(hit.updatedAt)}`].filter(Boolean).join(" · ")}
      snippet={hit.snippet}
    />
  );
}
