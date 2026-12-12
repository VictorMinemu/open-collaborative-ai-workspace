"use client";

import {
  Id,
  isSkillPath,
  SKILL_LIST_TABS,
  SKILL_PAGE_TABS,
  type SkillDetailView,
  type SkillListTab,
  type SkillPageTab,
  type SkillRowView,
  StoreSkillName,
  SYSTEM_SKILLS,
} from "@ocw/contracts";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { useGrain } from "@/components/shell/module-gate";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import {
  downloadSkillsZip,
  downloadSkillZip,
  skillErrorText,
  useBuiltinSkill,
  useSkill,
  useSkillMutations,
  useSkills,
} from "@/lib/skills-queries";
import { ExportDialog } from "./export-dialog";
import { ImportSkillsPage } from "./import-skills-page";
import { NewSkillPage } from "./new-skill-page";
import { OverviewTab } from "./overview-tab";
import { factsOf } from "./skill-facts";
import { SkillHeader, stateControlOf } from "./skill-header";
import { SkillList, type SkillListGroupProps } from "./skill-list";
import { pageTabs, SkillPage, type SkillPageState } from "./skill-page";
import type { SkillRowActions } from "./skill-row";
import { SkillStrips, stripsOf } from "./skill-strips";
import { SkillsEmpty, type SkillsEmptyReason } from "./skills-empty";
import { SkillsPage } from "./skills-page";

/**
 * The Skills section's containers (07.27 plan 33; D-13, D-15, D-16, D-17, D-62; UI-SPEC Routes, R1-R13, CD-1, CD-10):
 * they read the URL (validated here, before any request), call `skills-queries` and hand data and acts to the plan 21
 * to 24 presentational components. Hiding a control is cosmetic: the API decides every read and every act again.
 */

// ---------------------------------------------------------------- URL state

type Params = Pick<URLSearchParams, "get">;

/** A control character (C0, DEL, C1): never a search. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
/** A seq as the API writes it: 1 to 999,999,999, no leading zero, no exponent. */
const SEQ = /^[1-9][0-9]{0,8}$/u;
const COMPARE = /^([1-9][0-9]{0,8})\.\.([1-9][0-9]{0,8})$/u;
const SEARCH_MAX = 100;

export interface SkillsListState {
  tab: SkillListTab;
  q: string;
}

function validQuery(q: string | null): string {
  if (q === null || q.length > SEARCH_MAX || CONTROL.test(q)) return "";
  return q;
}

/** `/skills?tab=&q=`: an unknown tab is `mine`; a query over 100 characters or with a control character is empty. */
export function skillsListState(params: Params): SkillsListState {
  const tab = params.get("tab");
  return {
    tab: (SKILL_LIST_TABS as readonly string[]).includes(tab ?? "") ? (tab as SkillListTab) : "mine",
    q: validQuery(params.get("q")),
  };
}

export function skillsListHref({ tab, q }: SkillsListState): string {
  const params = new URLSearchParams();
  if (tab !== "mine") params.set("tab", tab);
  const query = validQuery(q);
  if (query) params.set("q", query);
  const s = params.toString();
  return s ? `/skills?${s}` : "/skills";
}

export interface SkillPageUrlState {
  tab: SkillPageTab;
  /** A file inside the skill (`SkillPath`). */
  path: string | null;
  /** A saved version's seq. */
  v: number | null;
  compare: { from: number; to: number } | null;
  /** A review to open (`SkillReviewSheet`). */
  review: string | null;
  /** An agent's draft to load into the working copy. */
  draft: string | null;
}

/**
 * `/skills/<id>?tab=&path=&v=&compare=&review=&draft=`: every value is checked; a bad one is dropped (its default). A
 * tab the viewer doesn't have (`tabs`, the server's list; null while it loads) is Overview; a built-in keeps Overview
 * and Files. With no tab, a valid `review` opens Versions and a valid `draft` opens Files.
 */
export function skillPageState(
  params: Params,
  { tabs, builtin = false }: { tabs: readonly SkillPageTab[] | null; builtin?: boolean; skillId?: string },
): SkillPageUrlState {
  const allowed: readonly SkillPageTab[] = builtin ? ["overview", "files"] : (tabs ?? SKILL_PAGE_TABS);
  const id = (value: string | null) => (value !== null && Id.safeParse(value).success ? value : null);
  const seq = (value: string | null) => (value !== null && SEQ.test(value) ? Number(value) : null);

  const rawPath = params.get("path");
  const path = rawPath !== null && isSkillPath(rawPath) ? rawPath : null;
  const review = builtin ? null : id(params.get("review"));
  const draft = builtin ? null : id(params.get("draft"));
  const v = builtin ? null : seq(params.get("v"));
  const m = builtin ? null : COMPARE.exec(params.get("compare") ?? "");
  const compare = m && m[1] !== m[2] ? { from: Number(m[1]), to: Number(m[2]) } : null;

  const asked = params.get("tab");
  let tab: SkillPageTab;
  if ((SKILL_PAGE_TABS as readonly string[]).includes(asked ?? "")) tab = asked as SkillPageTab;
  else if (review) tab = "versions";
  else if (draft) tab = "files";
  else tab = "overview";
  if (!allowed.includes(tab)) tab = "overview";

  return { tab, path, v, compare, review, draft };
}

export function skillPageHref(base: string, state: SkillPageUrlState): string {
  const params = new URLSearchParams();
  if (state.tab !== "overview") params.set("tab", state.tab);
  if (state.path) params.set("path", state.path);
  if (state.v) params.set("v", String(state.v));
  if (state.compare) params.set("compare", `${state.compare.from}..${state.compare.to}`);
  if (state.review) params.set("review", state.review);
  if (state.draft) params.set("draft", state.draft);
  const s = params.toString();
  return s ? `${base}?${s}` : base;
}

const noop = () => undefined;

// ---------------------------------------------------------------- /skills

const DOWNLOAD_FAILED = "Couldn't download the ZIP. Try again.";

function emptyReason(tab: SkillListTab, groups: readonly unknown[], canCreate: boolean): SkillsEmptyReason {
  if (tab === "mine" && !canCreate) return "no_create";
  if (tab === "team" && groups.length === 0) return "no_team";
  return "none";
}

/** The busy check of a row: one of the row acts is in flight for this skill. */
type PendingAct = { isPending: boolean; variables?: unknown };
function busyFor(acts: readonly PendingAct[]) {
  return (row: SkillRowView) =>
    acts.some(
      (a) => a.isPending && (a.variables as { skillId?: string } | undefined)?.skillId === row.id && !!row.id,
    );
}

/** `/skills`: the five tabs, their grouped lists, Export skills… and one-tap Install with Undo. */
export function SkillsSectionContainer() {
  const router = useRouter();
  const params = useSearchParams();
  const url = skillsListState(params);
  const [query, setQuery] = useState(url.q);
  const [exporting, setExporting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const me = useMe();
  const canCreate = useGrain("skill.create") === "on";
  const canPublish = useGrain("skill.publish") === "on";

  const list = useSkills({ tab: url.tab, q: validQuery(query) });
  const shared = useSkills({ tab: "shared", q: "" });
  const offers =
    shared.groups.find((g) => g.key === "offers")?.rows.filter((r) => r.offer?.state === "offered").length ??
    0;
  const m = useSkillMutations(null);

  const go = (next: SkillsListState) => router.replace(skillsListHref(next), { scroll: false });

  const groups: SkillListGroupProps[] = list.groups.map((g) => ({
    id: g.key,
    title: g.label,
    rows: g.rows,
    onMore: g.cursor ? () => void list.showMore(g.key) : undefined,
    loadingMore: list.loadingMore === g.key,
  }));
  const rows = list.groups.flatMap((g) => g.rows);

  const rowActions: SkillRowActions = {
    onInstall: (row) => {
      if (row.id) m.install.mutate({ skillId: row.id, title: row.title });
    },
    onChannel: (row, channel) => {
      if (row.id) m.setChannel.mutate({ skillId: row.id, title: row.title, channel });
    },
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
    onUnpin: (row) => {
      if (row.id) m.unpin.mutate({ skillId: row.id, title: row.title, channel: row.viewer.channel });
    },
    onUninstall: (row) => {
      if (row.id) m.uninstall.mutate({ skillId: row.id, title: row.title, channel: row.viewer.channel });
    },
    onOfferInstall: (row) => {
      if (row.id) m.offerInstall.mutate({ skillId: row.id, title: row.title });
    },
    onOfferReject: (row) => {
      if (row.id) m.offerReject.mutate({ skillId: row.id, title: row.title });
    },
    busy: busyFor([m.install, m.uninstall, m.setChannel, m.pin, m.unpin, m.offerInstall, m.offerReject]),
  };

  const download = async (ids: string[]) => {
    setDownloading(true);
    try {
      await downloadSkillsZip(ids);
      setExporting(false);
    } catch (err) {
      toast.error(skillErrorText(err, DOWNLOAD_FAILED));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <SkillsPage
      tab={url.tab}
      onTabChange={(tab) => go({ tab, q: query })}
      offers={offers}
      canCreate={canCreate}
      importHref="/skills/import"
      onNew={() => router.push("/skills/new")}
    >
      <SkillList
        groups={groups}
        query={query}
        onQueryChange={(q) => {
          setQuery(q);
          go({ tab: url.tab, q });
        }}
        onExport={() => setExporting(true)}
        state={list.isError ? "error" : list.data ? "ready" : "loading"}
        onRetry={() => void list.refetch()}
        retrying={list.isFetching}
        empty={
          <SkillsEmpty
            tab={url.tab}
            reason={emptyReason(url.tab, list.groups, canCreate)}
            canCreate={canCreate}
            canPublish={canPublish}
            onNew={() => router.push("/skills/new")}
            onExplore={() => go({ tab: "explore", q: "" })}
          />
        }
        viewerId={me.data?.user.id ?? ""}
        rowActions={rowActions}
      />
      <ExportDialog
        open={exporting}
        onOpenChange={setExporting}
        rows={rows}
        onDownload={(ids) => void download(ids)}
        downloading={downloading}
      />
    </SkillsPage>
  );
}

// ---------------------------------------------------------------- /skills/<id>

/** A 4xx on the page's read (not found, not readable, a bad id) is the one unavailable state; the rest can be retried. */
function pageStateOf(q: { data?: unknown; isError: boolean; error: unknown }): SkillPageState {
  if (q.isError)
    return isApiError(q.error) && q.error.status >= 400 && q.error.status < 500 ? "unavailable" : "error";
  return q.data ? "ready" : "loading";
}

/** A tab's frame while its data loads (Tasks 2 and 3 fill Files, Versions, Usage and Access). */
function TabLoading() {
  return (
    <div className="mx-auto grid w-full max-w-4xl gap-2 px-4 py-6 sm:px-6" aria-busy>
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-12 rounded-lg" />
      ))}
    </div>
  );
}

function copyLink(href: string) {
  const link = `${window.location.origin}${href}`;
  navigator.clipboard.writeText(link).then(
    () => toast("Link copied."),
    () => toast.error("Couldn't copy the link."),
  );
}

/** `/skills/<id>`: the skill's header, strips and tabs. An id that isn't one renders the unavailable state, no request. */
export function SkillPageContainer({ skillId }: { skillId: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const id = Id.safeParse(skillId).success ? skillId : null;
  const base = `/skills/${encodeURIComponent(skillId)}`;
  const me = useMe();
  const v = skillPageState(params, { tabs: null }).v;
  const q = useSkill(id, v);
  const detail = q.data;
  const url = skillPageState(params, { tabs: detail ? pageTabs(detail) : null, skillId });
  const m = useSkillMutations(id);

  const go = (patch: Partial<SkillPageUrlState>) =>
    router.replace(skillPageHref(base, { ...url, ...patch }), { scroll: false });

  if (!id) return <SkillPage state="unavailable" tab="overview" onTab={noop} onRetry={noop} />;
  const state = pageStateOf(q);
  if (state !== "ready" || !detail) {
    return (
      <SkillPage
        state={state}
        tab={url.tab}
        onTab={(tab) => go({ tab })}
        onRetry={() => void q.refetch()}
        retrying={q.isFetching}
      />
    );
  }

  return (
    <SkillPage
      state="ready"
      detail={detail}
      tab={url.tab}
      onTab={(tab) => go({ tab })}
      onRetry={() => void q.refetch()}
      retrying={q.isFetching}
      header={
        <SkillHeader
          detail={detail}
          viewerId={me.data?.user.id ?? null}
          stateControl={pageStateControl(detail, m)}
          menu={{
            onExport: () => {
              downloadSkillZip(id, url.v ?? undefined).catch((err: unknown) =>
                toast.error(skillErrorText(err, DOWNLOAD_FAILED)),
              );
            },
            onCopyLink: () => copyLink(base),
            onUpdateFromSource: () => router.push(`/skills/import?update=${encodeURIComponent(id)}`),
          }}
        />
      }
      strips={
        <SkillStrips
          {...stripsOf(detail)}
          offerBusy={m.offerInstall.isPending || m.offerReject.isPending}
          onOfferInstall={() => m.offerInstall.mutate({ skillId: id, title: detail.title })}
          onOfferReject={() => m.offerReject.mutate({ skillId: id, title: detail.title })}
          onMarkReviewed={noop}
          onRestore={() => m.restore.mutate({ title: detail.title })}
        />
      }
    >
      {url.tab === "overview" ? (
        <OverviewTab
          body={detail.body}
          skillId={detail.id}
          facts={factsOf(detail)}
          installedReader={detail.viewer.state === "installed" || detail.viewer.state === "required"}
          oldVersion={
            url.v && detail.stable?.seq !== detail.shown.seq
              ? { version: detail.shown.version, onBackToStable: () => go({ v: null }) }
              : undefined
          }
        />
      ) : (
        <TabLoading />
      )}
    </SkillPage>
  );
}

type Mutations = ReturnType<typeof useSkillMutations>;

/** The header's install control: the state from the answer, the acts through `useSkillMutations`. */
function pageStateControl(detail: SkillDetailView, m: Mutations) {
  const ref = { skillId: detail.id, title: detail.title };
  const running = detail.running ?? detail.stable;
  const busy = busyFor([m.install, m.uninstall, m.setChannel, m.pin, m.unpin]);
  return {
    ...stateControlOf(detail),
    busy: busy({ id: detail.id } as SkillRowView),
    onInstall: () => m.install.mutate(ref),
    onChannel: (channel: "stable" | "candidate") => m.setChannel.mutate({ ...ref, channel }),
    onPin: () => {
      if (running)
        m.pin.mutate({ ...ref, channel: detail.viewer.channel, seq: running.seq, version: running.version });
    },
    onUnpin: () => m.unpin.mutate({ ...ref, channel: detail.viewer.channel }),
    onUninstall: () => m.uninstall.mutate({ ...ref, channel: detail.viewer.channel }),
  };
}

// ---------------------------------------------------------------- /skills/builtin/<name>

/** `/skills/builtin/<name>`: a skill shipped with OCW, Overview and Files, read only. `onboarding` is internal. */
export function BuiltinSkillContainer({ name }: { name: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const valid = StoreSkillName.safeParse(name).success && name !== SYSTEM_SKILLS.onboarding;
  const base = `/skills/builtin/${encodeURIComponent(name)}`;
  const q = useBuiltinSkill(valid ? name : null);
  const detail = q.data;
  const url = skillPageState(params, { tabs: null, builtin: true });
  const go = (patch: Partial<SkillPageUrlState>) =>
    router.replace(skillPageHref(base, { ...url, ...patch }), { scroll: false });

  if (!valid) return <SkillPage state="unavailable" tab="overview" onTab={noop} onRetry={noop} />;
  const state = pageStateOf(q);
  if (state !== "ready" || !detail) {
    return (
      <SkillPage
        state={state}
        tab={url.tab}
        onTab={(tab) => go({ tab })}
        onRetry={() => void q.refetch()}
        retrying={q.isFetching}
      />
    );
  }
  return (
    <SkillPage
      state="ready"
      detail={detail}
      tab={url.tab}
      onTab={(tab) => go({ tab })}
      onRetry={() => void q.refetch()}
      header={
        <SkillHeader
          detail={detail}
          viewerId={null}
          stateControl={{
            ...stateControlOf(detail),
            busy: false,
            onInstall: noop,
            onChannel: noop,
            onPin: noop,
            onUnpin: noop,
            onUninstall: noop,
          }}
          menu={{ onExport: noop, onCopyLink: () => copyLink(base) }}
        />
      }
    >
      {url.tab === "overview" ? (
        <OverviewTab body={detail.body} skillId={detail.name} builtin facts={factsOf(detail)} />
      ) : (
        <TabLoading />
      )}
    </SkillPage>
  );
}

// ---------------------------------------------------------------- /skills/new and /skills/import

/** `/skills/new`: a new personal skill (Task 3 adds the draft prefill and the create call). */
export function NewSkillContainer() {
  const router = useRouter();
  const canCreate = useGrain("skill.create") !== "off";
  return (
    <NewSkillPage
      canCreate={canCreate}
      pending={false}
      onCreate={noop}
      onCancel={() => router.push("/skills")}
      onImport={() => router.push("/skills/import")}
    />
  );
}

/** `/skills/import`: import skills from a ZIP or a Git repository (Task 3 adds the import itself). */
export function ImportSkillsContainer(): ReactNode {
  const [source, setSource] = useState<"zip" | "git">("zip");
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  return (
    <ImportSkillsPage
      source={source}
      onSourceChange={setSource}
      allowedHosts={[]}
      today={null}
      maxBytes={undefined}
      phase="choose"
      url={gitUrl}
      onUrlChange={setGitUrl}
      gitRef={gitRef}
      onRefChange={setGitRef}
      onFile={noop}
      onRead={noop}
      onCancel={noop}
      onRetry={noop}
    />
  );
}
