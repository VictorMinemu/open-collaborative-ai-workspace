"use client";

import type { SkillPackView, SkillRowView } from "@ocw/contracts";
import { Check, Layers, Plus } from "lucide-react";
import Link from "next/link";
import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { SkillRow, type SkillRowActions } from "./skill-row";
import { SKILLS_COPY } from "./skills-page";

/**
 * Explore › Packs (07.45 D-18, D-21, D-22): a responsive grid of the built-in packs (one column on a phone, two from
 * 768, three from 1024), each card with its title (a link to `/skills/packs/<id>`), its one line, its skill count, how
 * many are in use for the viewer and one-tap Install pack. With a search, the catalog skills the server matched follow
 * as standard rows. Every number comes from the server's answer; nothing is decided here. Text is rendered as text.
 */

export const PACKS_COPY = {
  group: (n: number) => SKILLS_COPY.group("Packs", n),
  catalogGroup: (n: number) => SKILLS_COPY.group("Built-in skills", n),
  skills: (n: number) => (n === 1 ? "1 skill" : `${n.toLocaleString("en-US")} skills`),
  packs: (n: number) => (n === 1 ? "1 pack" : `${n.toLocaleString("en-US")} packs`),
  installed: "Installed",
  partly: (k: number, n: number) => `${k} of ${n} installed`,
  install: "Install pack",
  installing: "Installing…",
  installTitle: (title: string) => `Install pack ${title}`,
  open: (title: string) => `${title}, built-in pack`,
} as const;

/** "Installed" when every skill of the pack is in use, "3 of 6 installed" when some are, else nothing. */
export function packStateWords(pack: Pick<SkillPackView, "skillCount" | "installedCount">): string | null {
  if (pack.skillCount > 0 && pack.installedCount >= pack.skillCount) return PACKS_COPY.installed;
  if (pack.installedCount > 0) return PACKS_COPY.partly(pack.installedCount, pack.skillCount);
  return null;
}

export const packHref = (packId: string) => `/skills/packs/${encodeURIComponent(packId)}`;

/** Every skill of the pack is in use for the viewer (Install pack has nothing left to do). */
export const packComplete = (pack: Pick<SkillPackView, "skillCount" | "installedCount">) =>
  pack.skillCount > 0 && pack.installedCount >= pack.skillCount;

export function PackCard({
  pack,
  onInstall,
  busy = false,
}: {
  pack: SkillPackView;
  onInstall: (pack: SkillPackView) => void;
  busy?: boolean;
}) {
  const state = packStateWords(pack);
  const complete = packComplete(pack);
  return (
    <li
      data-testid="pack-card"
      data-pack-id={pack.id}
      data-complete={String(complete)}
      className="relative flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs transition-colors hover:bg-accent/40"
    >
      <div className="flex min-w-0 items-start gap-3">
        <span
          aria-hidden
          className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-soft-foreground"
        >
          <Layers className="size-4" />
        </span>
        <div className="grid min-w-0 gap-1">
          <Link
            href={packHref(pack.id)}
            aria-label={PACKS_COPY.open(pack.title)}
            data-testid="pack-card-link"
            className={cn(
              "min-w-0 truncate font-semibold text-sm outline-none",
              "after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring/40",
            )}
          >
            {pack.title}
          </Link>
          <p className="line-clamp-2 text-muted-foreground text-xs leading-4">{pack.description}</p>
        </div>
      </div>
      <div className="mt-auto flex min-w-0 items-center justify-between gap-2">
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted-foreground text-xs">
          <span>{PACKS_COPY.skills(pack.skillCount)}</span>
          {state ? (
            <>
              <span aria-hidden>·</span>
              <span
                data-testid="pack-state"
                className={cn(
                  "inline-flex items-center gap-1",
                  complete && "font-medium text-emerald-700 dark:text-emerald-300",
                )}
              >
                {complete ? <Check aria-hidden className="size-3.5" /> : null}
                {state}
              </span>
            </>
          ) : null}
        </p>
        <Button
          size="sm"
          variant={complete ? "outline" : "default"}
          data-testid="pack-install"
          aria-label={PACKS_COPY.installTitle(pack.title)}
          aria-busy={busy || undefined}
          disabled={complete || busy}
          onClick={() => onInstall(pack)}
          className="relative z-10 shrink-0 max-lg:h-11"
        >
          {busy ? <Spinner /> : complete ? <Check aria-hidden /> : <Plus aria-hidden />}
          {busy ? PACKS_COPY.installing : complete ? PACKS_COPY.installed : PACKS_COPY.install}
        </Button>
      </div>
    </li>
  );
}

/**
 * The Packs group and, with a search, the matching catalog skills. Renders nothing when neither has anything to show,
 * so a search without a match falls back to the list's own empty logic.
 */
export function PackGrid({
  packs,
  skills,
  query,
  viewerId,
  rowActions,
  onInstall,
  busy,
}: {
  packs: readonly SkillPackView[];
  /** The catalog skills the server matched (only with a search). */
  skills: readonly SkillRowView[];
  query: string;
  viewerId: string;
  rowActions: SkillRowActions;
  onInstall: (pack: SkillPackView) => void;
  /** The pack whose install is in flight. */
  busy?: (packId: string) => boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const shownSkills = query.trim() ? skills : [];
  if (packs.length === 0 && shownSkills.length === 0) return null;
  const heading = "text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground";
  return (
    <>
      {packs.length > 0 ? (
        <section
          aria-labelledby={`packs-${uid}`}
          data-testid="skills-packs"
          data-group="packs"
          className="grid gap-2"
        >
          <h2 id={`packs-${uid}`} className={heading}>
            {PACKS_COPY.group(packs.length)}
          </h2>
          <ul
            aria-labelledby={`packs-${uid}`}
            data-testid="pack-grid"
            className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
          >
            {packs.map((p) => (
              <PackCard key={p.id} pack={p} onInstall={onInstall} busy={busy?.(p.id) ?? false} />
            ))}
          </ul>
        </section>
      ) : null}
      {shownSkills.length > 0 ? (
        <section
          aria-labelledby={`catalog-${uid}`}
          data-testid="skills-group"
          data-group="catalog"
          className="grid gap-2"
        >
          <h2 id={`catalog-${uid}`} className={heading}>
            {PACKS_COPY.catalogGroup(shownSkills.length)}
          </h2>
          <ul aria-labelledby={`catalog-${uid}`} className="divide-y rounded-xl border bg-card shadow-xs">
            {shownSkills.map((row) => (
              <SkillRow key={row.id ?? row.name} row={row} viewerId={viewerId} actions={rowActions} />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
