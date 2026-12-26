"use client";

import {
  SkillDetailView,
  type SkillOptionScope,
  type SkillPackDetailResponse,
  SkillPackId,
  type SkillRowView,
  type SkillRuleTarget,
} from "@ocw/contracts";
import { useQueries } from "@tanstack/react-query";
import { Check, ChevronLeft, Layers, Minus, Plus, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { PageHeader } from "@/components/shell/page-header";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { api, isApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { STORE_REFUSAL_SENTENCES } from "@/lib/skills-model";
import {
  noRetryOn4xx,
  skillQueryKeys,
  usePack,
  usePackMutations,
  useSkillMutations,
} from "@/lib/skills-queries";
import { cn } from "@/lib/utils";
import { RequireDialog } from "./require-dialog";
import { PACKS_COPY, packComplete, packStateWords } from "./skill-packs";
import { SkillRow, type SkillRowActions } from "./skill-row";

/**
 * `/skills/packs/<packId>` (07.45 D-19, D-21, D-22): a built-in pack's page. The header (title, one line, who it is for)
 * with Install pack and Uninstall pack, Require for… only when the server answered a target (`requireTargets`, never
 * computed here), then the pack's skills as standard rows with their own Install. A skill an own same-name skill
 * replaces reads "Replaced by your company's skill «…»". Below 640 Install pack sits in a sticky bottom bar.
 */

export const PACK_PAGE_COPY = {
  back: "Back to Explore",
  backShort: "Explore",
  forWho: (roles: readonly string[]) => `For: ${roles.join(", ")}`,
  skills: "Skills in this pack",
  install: PACKS_COPY.install,
  installing: PACKS_COPY.installing,
  uninstall: "Uninstall pack",
  require: "Require for…",
  allInstalled: "Installed",
  unavailableBody: "It may have been removed, or Skills is off for you.",
  loadError: "Couldn't load this pack.",
  replaced: (whose: string) => `Replaced by ${whose} «`,
} as const;

/** Whose skill replaces a catalog one, from the winner's scope (personal: "your skill"). */
function whoseWords(scope: SkillOptionScope | null): string {
  if (scope === "personal") return "your skill";
  if (scope === "team") return "your team's skill";
  if (scope === "project") return "your project's skill";
  return "your company's skill";
}

function ReplacedByLine({ winner, whose }: { winner: { id: string; title: string }; whose: string }) {
  return (
    <p data-testid="pack-replaced-by" className="text-muted-foreground text-xs">
      {PACK_PAGE_COPY.replaced(whose)}
      <Link
        href={`/skills/${encodeURIComponent(winner.id)}`}
        className="relative z-10 text-foreground underline decoration-foreground/40 underline-offset-2 hover:decoration-foreground max-lg:after:absolute max-lg:after:-inset-x-5 max-lg:after:-inset-y-4 max-lg:after:content-['']"
      >
        {winner.title}
      </Link>
      {"»"}
    </p>
  );
}

export type PackPageState = "loading" | "error" | "unavailable" | "ready";

export interface PackPageProps {
  state: PackPageState;
  detail?: SkillPackDetailResponse;
  viewerId: string;
  rowActions: SkillRowActions;
  /** The scope of a replacing skill (read by the container); null while unknown. */
  winnerScope?: (skillId: string) => SkillOptionScope | null;
  onInstall: () => void;
  onUninstall: () => void;
  onRequire: () => void;
  installing?: boolean;
  uninstalling?: boolean;
  onRetry: () => void;
  retrying?: boolean;
}

function Band({ children }: { children?: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center border-b pl-1.5 sm:pl-4">
      <Link
        href="/skills?tab=explore"
        aria-label={PACK_PAGE_COPY.back}
        data-testid="pack-back"
        className="flex size-11 shrink-0 items-center justify-center gap-0.5 rounded-md text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 sm:h-8 sm:w-auto sm:px-1.5"
      >
        <ChevronLeft aria-hidden className="size-5 sm:size-4" />
        <span className="max-sm:sr-only">{PACK_PAGE_COPY.backShort}</span>
      </Link>
      <span aria-hidden className="mx-1 hidden h-5 w-px bg-border sm:block" />
      <div className="flex min-w-0 flex-1">{children}</div>
    </div>
  );
}

function InstallButton({
  complete,
  installing,
  onInstall,
  title,
  testId,
  className,
}: {
  complete: boolean;
  installing: boolean;
  onInstall: () => void;
  title: string;
  testId: string;
  className?: string;
}) {
  return (
    <Button
      data-testid={testId}
      aria-label={complete ? `${title}: ${PACK_PAGE_COPY.allInstalled}` : PACKS_COPY.installTitle(title)}
      aria-busy={installing || undefined}
      variant={complete ? "outline" : "default"}
      disabled={complete || installing}
      onClick={onInstall}
      className={className}
    >
      {installing ? <Spinner /> : complete ? <Check aria-hidden /> : <Plus aria-hidden />}
      {installing
        ? PACK_PAGE_COPY.installing
        : complete
          ? PACK_PAGE_COPY.allInstalled
          : PACK_PAGE_COPY.install}
    </Button>
  );
}

export function PackPage({
  state,
  detail,
  viewerId,
  rowActions,
  winnerScope,
  onInstall,
  onUninstall,
  onRequire,
  installing = false,
  uninstalling = false,
  onRetry,
  retrying,
}: PackPageProps) {
  if (state === "loading") {
    return (
      <div data-testid="pack-page-loading" aria-busy="true" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Band>
          <div className="flex min-h-14 flex-1 items-center gap-2.5 px-1.5 py-2.5 sm:px-2">
            <Skeleton className="h-4 w-48 max-w-full motion-reduce:animate-none" />
          </div>
        </Band>
        <div className="mx-auto grid w-full max-w-4xl gap-2 px-4 py-6 sm:px-6">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-14 rounded-lg motion-reduce:animate-none" />
          ))}
        </div>
      </div>
    );
  }
  if (state === "error") {
    return (
      <div data-testid="pack-page-error" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Band>
          <div className="min-h-14" />
        </Band>
        <ServerUnreachable title={PACK_PAGE_COPY.loadError} onRetry={onRetry} retrying={retrying} />
      </div>
    );
  }
  if (state === "unavailable" || !detail) {
    return (
      <div data-testid="pack-unavailable" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <EmptyState
          icon={Layers}
          title={STORE_REFUSAL_SENTENCES.skill_pack_not_found}
          description={PACK_PAGE_COPY.unavailableBody}
        >
          <Link
            href="/skills?tab=explore"
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), "max-lg:h-11")}
          >
            {PACK_PAGE_COPY.back}
          </Link>
        </EmptyState>
      </div>
    );
  }

  const { pack, skills, requireTargets } = detail;
  const complete = packComplete(pack);
  const stateWords = packStateWords(pack);
  const ownInstalls = skills.some((r) => r.viewer.state === "installed");
  const canRequire = requireTargets.org || requireTargets.units.length > 0;
  const lineFor = (row: SkillRowView) => {
    const by = row.viewer.hiddenBy;
    if (by?.reason !== "replaced_by_own") return undefined;
    return (
      <ReplacedByLine
        winner={{ id: by.skillId, title: by.title }}
        whose={whoseWords(winnerScope?.(by.skillId) ?? null)}
      />
    );
  };

  return (
    <div data-testid="pack-page" data-pack-id={pack.id} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <Band>
        <PageHeader
          className="min-w-0 flex-1 border-b-0 pl-1.5 sm:pl-2"
          title={<span title={pack.title}>{pack.title}</span>}
          icon={<Layers />}
          description={
            <>
              {PACKS_COPY.skills(pack.skillCount)}
              {stateWords ? ` · ${stateWords}` : null}
            </>
          }
          actions={
            <>
              {canRequire ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="pack-page-require"
                  onClick={onRequire}
                  className="max-lg:h-11"
                >
                  <ShieldCheck aria-hidden />
                  {PACK_PAGE_COPY.require}
                </Button>
              ) : null}
              {ownInstalls ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="pack-page-uninstall"
                  aria-busy={uninstalling || undefined}
                  disabled={uninstalling}
                  onClick={onUninstall}
                  className="max-lg:h-11"
                >
                  {uninstalling ? <Spinner /> : <Minus aria-hidden />}
                  {PACK_PAGE_COPY.uninstall}
                </Button>
              ) : null}
              <InstallButton
                testId="pack-page-install"
                complete={complete}
                installing={installing}
                onInstall={onInstall}
                title={pack.title}
                className="h-8 max-sm:hidden max-lg:h-11"
              />
            </>
          }
        />
      </Band>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-4xl gap-6 px-4 py-6 sm:px-6">
          <section className="grid gap-2 rounded-xl border bg-card p-4 shadow-xs">
            <p className="text-sm leading-5">{pack.description}</p>
            {pack.roles.length > 0 ? (
              <p data-testid="pack-roles" className="text-muted-foreground text-xs">
                {PACK_PAGE_COPY.forWho(pack.roles)}
              </p>
            ) : null}
          </section>
          <section aria-labelledby="pack-skills" data-testid="pack-skills" className="grid gap-2">
            <h2
              id="pack-skills"
              className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wider"
            >
              {`${PACK_PAGE_COPY.skills} · ${skills.length}`}
            </h2>
            <ul aria-labelledby="pack-skills" className="divide-y rounded-xl border bg-card shadow-xs">
              {skills.map((row) => (
                <SkillRow
                  key={row.id ?? row.name}
                  row={row}
                  viewerId={viewerId}
                  actions={rowActions}
                  hiddenLine={lineFor(row)}
                />
              ))}
            </ul>
          </section>
        </div>
      </div>
      <div
        data-testid="pack-page-sticky"
        className="sticky bottom-0 z-20 shrink-0 border-t bg-background/95 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur sm:hidden"
      >
        <InstallButton
          testId="pack-page-install-mobile"
          complete={complete}
          installing={installing}
          onInstall={onInstall}
          title={pack.title}
          className="h-11 w-full"
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- container

/** The skill page's own answer (same key and schema as `useSkill`), read only for a replacing skill's scope. */
function winnerQuery(skillId: string) {
  return {
    queryKey: skillQueryKeys.detail(skillId, null),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.get(`/api/v1/skills/${encodeURIComponent(skillId)}`, { schema: SkillDetailView, signal }),
    retry: noRetryOn4xx,
    staleTime: 30_000,
  };
}

/** Busy while a row act on that skill is in flight. */
type PendingAct = { isPending: boolean; variables?: unknown };
const busyFor = (acts: readonly PendingAct[]) => (row: SkillRowView) =>
  acts.some(
    (a) => a.isPending && !!row.id && (a.variables as { skillId?: string } | undefined)?.skillId === row.id,
  );

function unitName(detail: SkillPackDetailResponse, target: SkillRuleTarget): string {
  if (target.kind === "org") return "the whole company";
  return detail.requireTargets.units.find((u) => u.id === target.unitId)?.name ?? "the team";
}

/**
 * `/skills/packs/<packId>`: the id is checked before any request (an id the catalog could not hold is the unavailable
 * state); every act is one API call the server decides again.
 */
export function PackPageContainer({ packId }: { packId: string }) {
  const valid = SkillPackId.safeParse(packId).success;
  const query = usePack(valid ? packId : null);
  const me = useMe();
  const m = useSkillMutations(null);
  const acts = usePackMutations();
  const [requireOpen, setRequireOpen] = useState(false);
  const [requireTarget, setRequireTarget] = useState<SkillRuleTarget | null>(null);
  const detail = query.data;

  const winners = [
    ...new Set(
      (detail?.skills ?? [])
        .map((r) => r.viewer.hiddenBy)
        .filter((b) => b?.reason === "replaced_by_own")
        .map((b) => b?.skillId ?? ""),
    ),
  ].filter(Boolean);
  const winnerAnswers = useQueries({ queries: winners.map(winnerQuery) });
  const winnerScope = (skillId: string) => winnerAnswers[winners.indexOf(skillId)]?.data?.scope.kind ?? null;

  let state: PackPageState = "loading";
  if (!valid) state = "unavailable";
  else if (query.isError)
    state =
      isApiError(query.error) && query.error.status >= 400 && query.error.status < 500
        ? "unavailable"
        : "error";
  else if (detail) state = "ready";

  const rowActions: SkillRowActions = {
    onInstall: (row) => row.id && m.install.mutate({ skillId: row.id, title: row.title }),
    onChannel: (row, channel) =>
      row.id && m.setChannel.mutate({ skillId: row.id, title: row.title, channel }),
    onPin: (row) => {
      if (row.id && row.stable)
        m.pin.mutate({
          skillId: row.id,
          title: row.title,
          channel: row.viewer.channel,
          seq: row.stable.seq,
          version: row.stable.version,
        });
    },
    onUnpin: (row) =>
      row.id && m.unpin.mutate({ skillId: row.id, title: row.title, channel: row.viewer.channel }),
    onUninstall: (row) =>
      row.id && m.uninstall.mutate({ skillId: row.id, title: row.title, channel: row.viewer.channel }),
    busy: busyFor([m.install, m.uninstall, m.setChannel, m.pin, m.unpin]),
  };

  const titles = Object.fromEntries((detail?.skills ?? []).flatMap((r) => (r.id ? [[r.id, r.title]] : [])));
  const requireError = acts.require.error;
  const refusal = !requireError
    ? null
    : typeof navigator !== "undefined" && navigator.onLine === false
      ? { code: "offline" }
      : !isApiError(requireError)
        ? { code: "failed" }
        : requireError.status === 403
          ? { code: "not_allowed" }
          : {
              code: requireError.code,
              unitName: detail && requireTarget?.kind === "unit" ? unitName(detail, requireTarget) : null,
            };

  return (
    <>
      <PackPage
        state={state}
        detail={detail}
        viewerId={me.data?.user.id ?? ""}
        rowActions={rowActions}
        winnerScope={winnerScope}
        onInstall={() => detail && acts.install.mutate({ packId: detail.pack.id, title: detail.pack.title })}
        onUninstall={() =>
          detail && acts.uninstall.mutate({ packId: detail.pack.id, title: detail.pack.title, titles })
        }
        onRequire={() => {
          acts.require.reset();
          setRequireOpen(true);
        }}
        installing={acts.install.isPending}
        uninstalling={acts.uninstall.isPending}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
      {detail && requireOpen ? (
        <RequireDialog
          open
          title={detail.pack.title}
          mode="create"
          pack={{ skillCount: detail.pack.skillCount }}
          targets={{
            company: detail.requireTargets.org,
            units: detail.requireTargets.units.map((u) => ({
              id: u.id,
              name: u.name,
              kind: u.kind,
              disabledReason: u.readable ? undefined : "unreadable",
            })),
          }}
          stableVersion={{ seq: 1, version: "stable" }}
          impact={{ state: "ready", count: 0 }}
          flagged={false}
          pending={acts.require.isPending}
          refusal={refusal}
          onTarget={setRequireTarget}
          onConfirm={({ target }) =>
            acts.require.mutate(
              {
                packId: detail.pack.id,
                title: detail.pack.title,
                target,
                unit: unitName(detail, target),
              },
              { onSuccess: () => setRequireOpen(false) },
            )
          }
          onOpenChange={setRequireOpen}
        />
      ) : null}
    </>
  );
}
