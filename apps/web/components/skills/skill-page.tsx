"use client";

import {
  type BuiltinSkillView,
  SKILL_PAGE_TABS,
  type SkillDetailView,
  type SkillPageTab,
} from "@ocw/contracts";
import { ChevronLeft, Puzzle } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

/**
 * The skill page's frame (07.27 D-16, D-62; UI-SPEC § 2.1, § 2.10a; U-32): the back link, the header and strips the
 * container passes, the underline tabs and the active tab's body; and the loading, error and unavailable states.
 *
 * It reads a plan 01 view and calls back; it fetches nothing. The tabs come from the server's answer (`detail.tabs`):
 * Access only for maintainers (absent for everyone else, F2), Overview and Files only for a built-in skill. Every
 * string another person wrote (the title) is a text node.
 */

export const SKILL_PAGE_COPY = {
  back: "Back to Skills",
  backShort: "Skills",
  unavailableTitle: "This skill isn't available",
  unavailableBody: "It may have been deleted, or it isn't shared with you.",
  loadError: "Couldn't load this skill.",
  unsaved: "You have unsaved changes in Files.",
} as const;

const TAB_LABEL: Readonly<Record<SkillPageTab, string>> = {
  overview: "Overview",
  files: "Files",
  versions: "Versions",
  usage: "Usage",
  access: "Access",
};

/** The two answers a skill page renders: a store skill (`GET /skills/:id`) or a built-in one (`/skills/builtin/:name`). */
export type SkillPageDetail = SkillDetailView | BuiltinSkillView;

export function isBuiltinDetail(detail: SkillPageDetail): detail is BuiltinSkillView {
  return !("id" in detail);
}

/** The tabs the viewer sees, in the fixed order: the server's list (Access only for maintainers), built-in two. */
export function pageTabs(detail: SkillPageDetail): SkillPageTab[] {
  if (isBuiltinDetail(detail)) return ["overview", "files"];
  return SKILL_PAGE_TABS.filter(
    (t) => detail.tabs.includes(t) && (t !== "access" || detail.viewer.maintainer),
  );
}

export type SkillPageState = "loading" | "error" | "unavailable" | "ready";

export interface SkillPageProps {
  state: SkillPageState;
  detail?: SkillPageDetail;
  tab: SkillPageTab;
  onTab: (tab: SkillPageTab) => void;
  /** `SkillHeader` (the band beside the back link). */
  header?: ReactNode;
  /** `SkillStrips` (offer, required, outside content, archived, hidden by). */
  strips?: ReactNode;
  /** The active tab's body. */
  children?: ReactNode;
  growth?: ReactNode;
  /** The maintainer's working copy has changes: a slim line on every other tab opens Files (§ 2.5). */
  unsavedLine?: boolean;
  onRetry: () => void;
  retrying?: boolean;
}

function BackLink() {
  return (
    <Link
      href="/skills"
      aria-label={SKILL_PAGE_COPY.back}
      data-testid="skill-back"
      className="flex size-11 shrink-0 items-center justify-center gap-0.5 rounded-md text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 sm:h-8 sm:w-auto sm:px-1.5"
    >
      <ChevronLeft aria-hidden className="size-5 sm:size-4" />
      <span className="max-sm:sr-only">{SKILL_PAGE_COPY.backShort}</span>
    </Link>
  );
}

/** The band: the back link, a divider and what sits beside it (the header, or a skeleton). */
function Band({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center border-b pl-1.5 sm:pl-4">
      <BackLink />
      <span aria-hidden className="mx-1 hidden h-5 w-px bg-border sm:block" />
      <div className="flex min-w-0 flex-1">{children}</div>
    </div>
  );
}

function LoadingPage() {
  return (
    <div data-testid="skill-page-loading" aria-busy="true" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <Band>
        <div className="flex min-h-14 flex-1 items-center gap-2.5 px-1.5 py-2.5 sm:px-2">
          <Skeleton className="size-[18px] rounded motion-reduce:animate-none" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-4 w-48 max-w-full motion-reduce:animate-none" />
            <Skeleton className="h-3 w-64 max-w-full motion-reduce:animate-none" />
          </div>
        </div>
      </Band>
      <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
        <Skeleton className="h-64 rounded-xl motion-reduce:animate-none" />
      </div>
    </div>
  );
}

export function SkillPage({
  state,
  detail,
  tab,
  onTab,
  header,
  strips,
  children,
  growth,
  unsavedLine = false,
  onRetry,
  retrying,
}: SkillPageProps) {
  if (state === "loading") return <LoadingPage />;
  if (state === "error") {
    return (
      <div data-testid="skill-page-error" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Band>
          <div className="min-h-14" />
        </Band>
        <ServerUnreachable title={SKILL_PAGE_COPY.loadError} onRetry={onRetry} retrying={retrying} />
      </div>
    );
  }
  if (state === "unavailable" || !detail) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div data-testid="skill-unavailable" className="flex flex-1 flex-col">
          <EmptyState
            icon={Puzzle}
            title={SKILL_PAGE_COPY.unavailableTitle}
            description={SKILL_PAGE_COPY.unavailableBody}
          >
            <Link
              href="/skills"
              className={cn(buttonVariants({ variant: "outline", size: "sm" }), "max-lg:h-11")}
            >
              {SKILL_PAGE_COPY.back}
            </Link>
          </EmptyState>
        </div>
      </div>
    );
  }

  const builtin = isBuiltinDetail(detail);
  const tabs = pageTabs(detail);
  const active = tabs.includes(tab) ? tab : "overview";
  return (
    <div
      data-testid="skill-page"
      data-skill-id={builtin ? detail.name : detail.id}
      data-scope={builtin ? "builtin" : detail.scope.kind}
      data-maintainer={String(!builtin && detail.viewer.maintainer)}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <Band>{header}</Band>
      {strips}
      {unsavedLine && active !== "files" ? (
        <div className="shrink-0 px-4 pt-2 sm:px-6">
          <Button
            variant="link"
            size="sm"
            data-testid="skill-unsaved-line"
            onClick={() => onTab("files")}
            className="h-auto min-h-8 px-0 font-normal text-[13px] max-lg:min-h-11"
          >
            {SKILL_PAGE_COPY.unsaved}
          </Button>
        </div>
      ) : null}
      <Tabs
        variant="underline"
        value={active}
        onValueChange={(value) => onTab(value as SkillPageTab)}
        className="min-h-0 flex-1"
      >
        <TabsList aria-label={`${detail.title} sections`} className="shrink-0 px-2 sm:px-4">
          {tabs.map((t) => (
            <TabsTrigger key={t} value={t} data-testid={`skill-tab-${t}`}>
              {TAB_LABEL[t]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={active} className="scrollbar-thin flex min-h-0 flex-col overflow-y-auto">
          {children}
          {active === "overview" && !builtin && !detail.archived && detail.viewer.maintainer ? growth : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}
