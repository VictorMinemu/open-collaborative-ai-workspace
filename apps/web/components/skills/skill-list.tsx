"use client";

import type { SkillRowView } from "@ocw/contracts";
import { Download, Ellipsis, Search } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { AiChatMenu, AiChatMenuItem } from "@/components/ai-chat/ai-chat-header";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { matchesSkill } from "@/lib/skills-model";
import { SkillRow, type SkillRowActions } from "./skill-row";
import { SKILLS_COPY } from "./skills-page";

/**
 * A tab's list (07.27 D-15, U-2, U-4, CD-8, CD-10; UI-SPEC § 1.2–§ 1.5): the search (always shown), its count, the ⋯
 * menu with Export skills…, then one section per group ("YOURS · 3") with its rows, 50 at a time with Show more.
 * Groups come from the server in its order; the list only filters them by the query (title, name and description,
 * accent- and case-insensitive) and keeps In use's required rows first and the built-in last (§ 1.3). Loading shows four
 * row skeletons, an error the server-unreachable block with Try again.
 */

/** Rows a group shows before Show more (CD-8). */
export const SKILL_GROUP_PAGE = 50;

export interface SkillListGroupProps {
  /** The group key (`yours`, `in_use`, `unit:<id>`, …): a stable id for the heading and paging. */
  id: string;
  title: string;
  rows: readonly SkillRowView[];
  /** Before the title (a Team group's unit icon). */
  icon?: ReactNode;
  /** In place of the rows when the group has none and no query is set (My skills › Yours, § 1.5). */
  empty?: ReactNode;
  /** The server holds more rows than these (Explore, CD-8): Show more asks for them once the local ones are shown. */
  onMore?: () => void;
  loadingMore?: boolean;
}

/**
 * In use (§ 1.3, U-2): required first, then the server's order (installed by recency of use), the built-in last. A
 * stable partition: no clock and no timestamps on the row, so the server's recency order is kept inside each part.
 */
export function orderInUse<T extends Pick<SkillRowView, "viewer" | "scope">>(rows: readonly T[]): T[] {
  const rank = (r: T) => (r.viewer.state === "required" ? 0 : r.scope.kind === "builtin" ? 2 : 1);
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index)
    .map(({ row }) => row);
}

export function SkillList({
  groups,
  query,
  onQueryChange,
  onExport,
  state,
  onRetry,
  retrying = false,
  empty,
  viewerId,
  rowActions,
  lead,
}: {
  groups: readonly SkillListGroupProps[];
  query: string;
  onQueryChange: (q: string) => void;
  /** Opens the Export dialog (§ 8.6). */
  onExport: () => void;
  state: "loading" | "error" | "ready";
  onRetry: () => void;
  retrying?: boolean;
  /** The tab's empty state, when no group lists anything (a `SkillsEmpty`). */
  empty: ReactNode;
  viewerId: string;
  rowActions: SkillRowActions;
  /**
   * 07.45 D-18: what the tab shows before its groups, under the search (Explore's Packs group), with how many packs
   * and skills it lists so the count says them too. It shows once the list is ready.
   */
  lead?: { node: ReactNode; skills: number; packs: number };
}) {
  const q = query.trim();
  const filtered = groups.map((g) => {
    const rows = q ? g.rows.filter((r) => matchesSkill(r, q)) : g.rows;
    return { ...g, rows: g.id === "in_use" ? orderInUse(rows) : rows };
  });
  const shown = filtered.reduce((n, g) => n + g.rows.length, 0);
  const counted = shown + (lead?.skills ?? 0);
  const packs = lead?.packs ?? 0;
  const countWords =
    counted === 0 && packs === 0
      ? SKILLS_COPY.noMatch(q)
      : [counted > 0 ? SKILLS_COPY.count(counted) : null, packs > 0 ? packsWords(packs) : null]
          .filter(Boolean)
          .join(" · ");

  if (state === "error") {
    return <ServerUnreachable title={SKILLS_COPY.loadError} onRetry={onRetry} retrying={retrying} />;
  }

  let body: ReactNode;
  if (state === "loading") {
    body = <SkillsSkeleton />;
  } else if (q) {
    body =
      shown === 0
        ? null
        : filtered.map((g) =>
            g.rows.length > 0 ? (
              <SkillGroup key={g.id} group={g} viewerId={viewerId} actions={rowActions} />
            ) : null,
          );
  } else {
    const anything = filtered.some((g) => g.rows.length > 0 || g.empty !== undefined);
    body = anything
      ? filtered.map((g) =>
          g.rows.length > 0 || g.empty !== undefined ? (
            <SkillGroup key={g.id} group={g} viewerId={viewerId} actions={rowActions} />
          ) : null,
        )
      : empty;
  }

  return (
    <>
      <div className="grid">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1 md:max-w-sm">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              data-testid="skills-search"
              aria-label={SKILLS_COPY.search}
              placeholder={SKILLS_COPY.search}
              autoComplete="off"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              className="pl-9 max-md:h-11 max-md:text-base"
            />
          </div>
          <MoreMenu onExport={onExport} />
        </div>
        <p role="status" className="mt-1.5 text-muted-foreground text-xs empty:mt-0">
          {q && state === "ready" ? countWords : null}
        </p>
      </div>
      {state === "ready" ? lead?.node : null}
      {body}
    </>
  );
}

const packsWords = (n: number) => (n === 1 ? "1 pack" : `${n.toLocaleString("en-US")} packs`);

/** ⋯ with one item, Export skills… (a dropdown; a bottom sheet below 640). */
function MoreMenu({ onExport }: { onExport: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <AiChatMenu
      title={SKILLS_COPY.title}
      open={open}
      onOpenChange={setOpen}
      testId="skills-more-menu"
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={SKILLS_COPY.more}
          data-testid="skills-more"
          className="ml-auto max-lg:size-11"
        >
          <Ellipsis aria-hidden />
        </Button>
      }
    >
      <AiChatMenuItem icon={<Download />} testId="skills-more-export" onSelect={onExport}>
        {SKILLS_COPY.exportSkills}
      </AiChatMenuItem>
    </AiChatMenu>
  );
}

function SkillGroup({
  group,
  viewerId,
  actions,
}: {
  group: SkillListGroupProps;
  viewerId: string;
  actions: SkillRowActions;
}) {
  const headingId = `skills-group-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [limit, setLimit] = useState(SKILL_GROUP_PAGE);
  const rows = group.rows.slice(0, limit);
  const localMore = group.rows.length > limit;
  const more = localMore || group.onMore !== undefined;

  return (
    <section
      aria-labelledby={headingId}
      data-testid="skills-group"
      data-group={group.id}
      className="grid gap-2"
    >
      <h2
        id={headingId}
        className="flex items-center gap-1.5 font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wider [&_svg]:size-3.5"
      >
        {group.icon}
        {SKILLS_COPY.group(group.title, group.rows.length)}
      </h2>
      {rows.length === 0 ? (
        group.empty
      ) : (
        <>
          <ul aria-labelledby={headingId} className="divide-y rounded-xl border bg-card shadow-xs">
            {rows.map((row) => (
              <SkillRow
                key={row.id ?? `builtin:${row.name}`}
                row={row}
                viewerId={viewerId}
                actions={actions}
              />
            ))}
          </ul>
          {more ? (
            <Button
              variant="ghost"
              size="sm"
              data-testid="skills-show-more"
              disabled={group.loadingMore}
              className="w-full max-lg:h-11"
              onClick={() => {
                if (localMore) setLimit((n) => n + SKILL_GROUP_PAGE);
                else group.onMore?.();
              }}
            >
              {group.loadingMore ? <Spinner /> : null}
              {SKILLS_COPY.showMore}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}

/** Four row skeletons in the list's card (§ 1.5). */
function SkillsSkeleton() {
  return (
    <div aria-busy data-testid="skills-loading" className="grid gap-2">
      <Skeleton className="h-3 w-20" />
      <div className="grid gap-1">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-14 rounded-lg" />
        ))}
      </div>
    </div>
  );
}
