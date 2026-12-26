"use client";

import {
  Id,
  isSkillPath,
  SKILL_IMPORT_REFUSAL_CODES,
  SKILL_LIST_TABS,
  SKILL_PAGE_TABS,
  type SkillAccessView,
  type SkillDetailView,
  type SkillDiffView,
  type SkillDraftCardView,
  type SkillFileTreeView,
  type SkillFinding,
  type SkillImportRefusalCode,
  type SkillImportView,
  type SkillListTab,
  type SkillPageTab,
  type SkillPublishTarget,
  type SkillReviewStarted,
  type SkillRowView,
  type SkillRuleTarget,
  type SkillRuleView,
  type SkillUsageView,
  type SkillVersionView,
  StoreSkillName,
  SYSTEM_SKILLS,
} from "@ocw/contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Copy, Download, Pencil, Trash2 } from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { Fragment, type ReactElement, type ReactNode, useState } from "react";
import { toast } from "sonner";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { FileViewer } from "@/components/files/file-viewer";
import { RenameFileDialog } from "@/components/files/rename-file-dialog";
import { Markdown } from "@/components/markdown/markdown";
import { useGrain } from "@/components/shell/module-gate";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { fileActions, viewerActionContext } from "@/lib/file-actions";
import type { SkillFileLocator } from "@/lib/file-refs";
import type { FileSource } from "@/lib/file-source";
import { useUnits } from "@/lib/org-queries";
import { useMe, useMembers } from "@/lib/queries";
import { firstPublishTarget, publishChecksOf, reviewFileTextsOf } from "@/lib/skill-publish-checks";
import { OCW_PUBLISHER, scopeWords } from "@/lib/skills-model";
import {
  baseMovedOf,
  downloadSkillsZip,
  downloadSkillZip,
  newestSeq,
  readSkillFile,
  reviewOutcomeOf,
  ruleTargetKey,
  type SkillFilesVersion,
  saveBlob,
  skillErrorText,
  skillFileSource,
  skillVersionsQueryOptions,
  useBuiltinSkill,
  useLoadDraft,
  usePackMutations,
  usePacks,
  useSkill,
  useSkillAccess,
  useSkillDiff,
  useSkillDraftPrefill,
  useSkillFile,
  useSkillFiles,
  useSkillImport,
  useSkillImportsToday,
  useSkillImportView,
  useSkillMutations,
  useSkillPageReview,
  useSkillRuleImpact,
  useSkills,
  useSkillUsage,
  useSkillVersions,
  useWorkingCopy,
  useWorkingLineCounts,
} from "@/lib/skills-queries";
import { skillFileAdapter } from "@/lib/text-file-adapter";
import { AccessTab } from "./access-tab";
import { ArchiveDialog, SkillConfirmDialog } from "./archive-dialog";
import { ChangesBar, DiscardChangesDialog } from "./changes-bar";
import { DeleteSkillDialog } from "./delete-skill-dialog";
import { ExportDialog } from "./export-dialog";
import { FilesTab } from "./files-tab";
import { GrantRow } from "./grant-row";
import { GrowthExamples } from "./growth-examples";
import { GrowthReviews } from "./growth-review";
import { ImportSkillsPage, type ImportSkillsPhase, type ImportSkillsRefusalCode } from "./import-skills-page";
import { ImportSkillsPreview } from "./import-skills-preview";
import { ImportSkillsResult } from "./import-skills-result";
import { MarkSkillReviewedDialog, SKILL_REVIEW_FAILED } from "./mark-skill-reviewed-dialog";
import { NewFileDialog, normalizeNewPath, UploadFileButton, validateNewPath } from "./new-file-dialog";
import { NewSkillPage, type NewSkillPageProps, type NewSkillPrefill } from "./new-skill-page";
import { OverviewTab } from "./overview-tab";
import { PublishDialog } from "./publish-dialog";
import { RequireDialog } from "./require-dialog";
import { SaveVersionDialog } from "./save-version-dialog";
import { type ShareCandidate, ShareDialog } from "./share-dialog";
import { factsOf } from "./skill-facts";
import { SkillHeader, stateControlOf } from "./skill-header";
import { SkillList, type SkillListGroupProps } from "./skill-list";
import { PackGrid } from "./skill-packs";
import { pageTabs, SkillPage, type SkillPageState } from "./skill-page";
import { type ReviewFileText, SkillReviewSheet } from "./skill-review-sheet";
import type { SkillRowActions } from "./skill-row";
import { SkillStrips, stripsOf } from "./skill-strips";
import { SkillsEmpty, type SkillsEmptyReason } from "./skills-empty";
import { SkillsPage } from "./skills-page";
import { StopRequiringDialog } from "./stop-requiring-dialog";
import { UsageTab } from "./usage-tab";
import type { VersionActs, VersionsTabProps } from "./versions-tab";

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
  // 07.45 D-18: Explore starts with the built-in packs; its search also reaches packs and catalog skills.
  const explore = url.tab === "explore";
  const packs = usePacks(validQuery(query), explore);
  const packActs = usePackMutations();

  const go = (next: SkillsListState) => router.replace(skillsListHref(next), { scroll: false });

  // § 1.5: My skills › Yours and Explore › Available to you are replaced by the tab's empty state when they list
  // nothing, while In use and Built in keep listing (the built-in skill at least).
  const groupEmpty = (key: string): ReactNode | undefined => {
    const own = url.tab === "mine" && key === "yours";
    if (!own && !(url.tab === "explore" && key === "available")) return undefined;
    return (
      <SkillsEmpty
        tab={url.tab}
        reason={own && !canCreate ? "no_create" : "none"}
        canCreate={canCreate}
        canPublish={canPublish}
        onNew={() => router.push("/skills/new")}
        onExplore={own ? () => go({ tab: "explore", q: "" }) : undefined}
      />
    );
  };
  const groups: SkillListGroupProps[] = list.groups.map((g) => ({
    id: g.key,
    title: g.label,
    rows: g.rows,
    empty: groupEmpty(g.key),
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

  const packRows = packs.data && validQuery(query).trim() ? packs.data.skills : [];
  const lead =
    explore && packs.data
      ? {
          node: (
            <PackGrid
              packs={packs.data.packs}
              skills={packRows}
              query={validQuery(query)}
              viewerId={me.data?.user.id ?? ""}
              rowActions={rowActions}
              onInstall={(pack) => packActs.install.mutate({ packId: pack.id, title: pack.title })}
              busy={(packId) => packActs.install.isPending && packActs.install.variables?.packId === packId}
            />
          ),
          skills: packRows.length,
          packs: packs.data.packs.length,
        }
      : undefined;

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
        lead={lead}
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

/** A tab's frame while its data loads. */
function TabLoading() {
  return (
    <div className="mx-auto grid w-full max-w-4xl gap-2 px-4 py-6 sm:px-6" aria-busy>
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-12 rounded-lg" />
      ))}
    </div>
  );
}

/** The padded body of the Versions, Usage and Access tabs. */
function TabBody({ children }: { children: ReactNode }) {
  return <div className="mx-auto grid w-full max-w-4xl gap-4 px-4 py-6 sm:px-6">{children}</div>;
}

function copyText(text: string, done: string, failed: string) {
  navigator.clipboard.writeText(text).then(
    () => toast(done),
    () => toast.error(failed),
  );
}

function copyLink(href: string) {
  copyText(`${window.location.origin}${href}`, "Link copied.", "Couldn't copy the link.");
}

/** The versions view loads CodeMirror's diff only when Versions opens. */
const VersionsTab = dynamic<VersionsTabProps>(() => import("./versions-tab").then((m) => m.VersionsTab), {
  loading: () => <TabLoading />,
});

/** The dialog the skill page shows (one at a time; tests start from one). */
export type SkillPageDialog =
  | { kind: "share" }
  | { kind: "require"; target?: SkillRuleTarget; rule?: SkillRuleView }
  | { kind: "stop-rule"; rule: SkillRuleView }
  | { kind: "publish"; target?: SkillPublishTarget }
  | { kind: "promote"; seq: number; version: string }
  | { kind: "archive" }
  | { kind: "delete" }
  | { kind: "mark-reviewed"; seq: number; version: string }
  | { kind: "save-version" }
  | { kind: "discard" }
  | null;

type Mutations = ReturnType<typeof useSkillMutations>;
type WorkingCopy = ReturnType<typeof useWorkingCopy>;
type Go = (patch: Partial<SkillPageUrlState>) => void;

const FAILED = {
  share: "Couldn't share the skill. Try again.",
  require: "Couldn't require the skill. Try again.",
  stopRule: "Couldn't stop requiring the skill. Try again.",
  publish: "Couldn't send it for review. Try again.",
  archive: "Couldn't archive the skill. Try again.",
  delete: "Couldn't delete the skill. Try again.",
  markReviewed: SKILL_REVIEW_FAILED,
  saveVersion: "Couldn't save the version. Try again.",
  keep: "Couldn't keep your change. Try again.",
  rename: "Couldn't rename it. Try again.",
  deleteFile: "Couldn't delete the file. Try again.",
} as const;

/** A dialog's error sentence, or null (no error yet). */
function dialogError(err: unknown, couldnt: string): string | null {
  return err ? skillErrorText(err, couldnt) : null;
}

/** The findings of a 422 `skill_blocked` as `SkillFinding`s (the API sends `{ code, path, line }`, never a value). */
function blockedFindings(err: unknown): SkillFinding[] | null {
  if (!isApiError(err) || err.code !== "skill_blocked") return null;
  const raw = Array.isArray(err.details)
    ? err.details
    : (err.details as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((f): SkillFinding[] => {
    const o = f && typeof f === "object" ? (f as Record<string, unknown>) : null;
    if (!o || typeof o.code !== "string" || typeof o.path !== "string") return [];
    const line = typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined;
    return [{ code: o.code, severity: "block", path: o.path, line, count: 1 } as SkillFinding];
  });
}

/** `/skills/<id>`: the skill's header, strips and tabs. An id that isn't one renders the unavailable state, no request. */
export function SkillPageContainer({
  skillId,
  initialDialog = null,
}: {
  skillId: string;
  /** Tests start with a dialog open. */
  initialDialog?: SkillPageDialog;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const id = Id.safeParse(skillId).success ? skillId : null;
  const base = `/skills/${encodeURIComponent(skillId)}`;
  const me = useMe();
  const viewerId = me.data?.user.id ?? null;
  const v = skillPageState(params, { tabs: null }).v;
  const q = useSkill(id, v);
  const detail = q.data;
  const url = skillPageState(params, { tabs: detail ? pageTabs(detail) : null, skillId });
  const m = useSkillMutations(id);
  const [dialog, setDialog] = useState<SkillPageDialog>(initialDialog);

  const maintainer = detail?.viewer.maintainer ?? false;
  // A catalog skill (07.45 D-20) is published by OCW and read only: no working copy, edit, new version or growth.
  const catalog = detail?.scope.kind === "ocw";
  const editor = maintainer && !catalog;
  const hasTab = (t: SkillPageTab) => !!detail && pageTabs(detail).includes(t);
  const versions = useSkillVersions(id, !!detail);
  const wc = useWorkingCopy(id, editor);
  const access = useSkillAccess(id, hasTab("access"));
  const usage = useSkillUsage(id, url.tab === "usage" || dialog?.kind === "archive");
  const review = useSkillPageReview(url.review);
  // Once loaded, the draft leaves the URL: a reload must never load it again over what she changed since.
  useLoadDraft(id, url.draft, editor, () =>
    wc.loadDraft.mutate({ draftId: url.draft ?? "" }, { onSuccess: () => go({ draft: null }) }),
  );

  const go: Go = (patch) => router.replace(skillPageHref(base, { ...url, ...patch }), { scroll: false });
  const open = (next: SkillPageDialog) => setDialog(next);
  const close = () => setDialog(null);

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

  const ref = { skillId: id, title: detail.title };
  const markShown = () =>
    open({ kind: "mark-reviewed", seq: detail.shown.seq, version: detail.shown.version });

  let body: ReactNode;
  switch (url.tab) {
    case "files":
      body = (
        <SkillFilesPanel
          detail={detail}
          versions={versions.data}
          url={url}
          go={go}
          wc={wc}
          canEdit={editor && !detail.archived}
          dialog={dialog}
          setDialog={setDialog}
          queryClient={qc}
        />
      );
      break;
    case "versions":
      body = versions.data ? (
        <TabBody>
          <VersionsTab
            versions={versions.data}
            viewerId={viewerId}
            compare={url.compare}
            diff={undefined}
            onCompare={(from, to) => go({ compare: { from, to } })}
            onCloseCompare={() => go({ compare: null })}
            rows={(version) => versionActs(detail, version, m, go, open)}
          />
          {url.compare ? (
            <CompareDiff skillId={id} compare={url.compare} onClose={() => go({ compare: null })} />
          ) : null}
        </TabBody>
      ) : (
        <TabLoading />
      );
      break;
    case "usage":
      body = (
        <TabBody>
          <UsageTab usage={usage.data} loading={usage.isPending} />
        </TabBody>
      );
      break;
    case "access":
      body = access.data ? (
        <TabBody>
          <AccessTab
            access={access.data}
            ownerName={detail.owner?.name ?? OCW_PUBLISHER}
            isOwner={!!detail.owner && detail.owner.id === viewerId}
            archived={detail.archived}
            canShare={detail.acts.share}
            canPublish={detail.acts.publish}
            canRequire={detail.acts.enforce}
            canArchive={detail.acts.archive}
            canDelete={detail.acts.delete}
            deleteReason={detail.acts.deleteReason}
            onShare={() => open({ kind: "share" })}
            onPublish={() => open({ kind: "publish" })}
            onRequire={() => open({ kind: "require" })}
            onEditRule={(rule) => open({ kind: "require", rule, target: ruleTargetOf(rule) })}
            onStopRule={(rule) => open({ kind: "stop-rule", rule })}
            onArchive={() => open({ kind: "archive" })}
            onRestore={() => m.restore.mutate({ title: detail.title })}
            onDelete={() => open({ kind: "delete" })}
            onGrantLevel={(grant, level) => m.updateGrant.mutate({ grantId: grant.id, level })}
            onGrantRemove={(grant) => m.unshare.mutate({ grantId: grant.id, name: grant.grantee.name })}
          />
        </TabBody>
      ) : (
        <TabLoading />
      );
      break;
    default:
      body = (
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
      );
  }

  return (
    <>
      <SkillPage
        state="ready"
        detail={detail}
        tab={url.tab}
        onTab={(tab) => go({ tab, path: tab === "files" ? url.path : null })}
        onRetry={() => void q.refetch()}
        retrying={q.isFetching}
        growth={
          viewerId &&
          me.data &&
          editor &&
          (detail.scope.kind !== "personal" || detail.owner?.id === viewerId) ? (
            <>
              <GrowthReviews
                key={`${me.data.organization.id}:${viewerId}:${id}:${params.get("improvement") ?? ""}`}
                skillId={id}
                initial={params.get("improvement")}
              />
              <GrowthExamples
                key={`${me.data.organization.id}:${viewerId}:${id}`}
                skillId={id}
                viewerKey={`${me.data.organization.id}:${viewerId}`}
                shared={detail.scope.kind !== "personal"}
                version={detail.stable?.seq}
              />
            </>
          ) : null
        }
        unsavedLine={editor && (detail.workingCopy?.changedFiles ?? 0) > 0}
        header={
          <SkillHeader
            detail={detail}
            viewerId={viewerId}
            stateControl={pageStateControl(detail, m)}
            onShare={() => open({ kind: "share" })}
            menu={{
              onExport: () => {
                downloadSkillZip(id, url.v ?? undefined).catch((err: unknown) =>
                  toast.error(skillErrorText(err, DOWNLOAD_FAILED)),
                );
              },
              onCopyLink: () => copyLink(base),
              onUpdateFromSource: () => router.push(`/skills/import?update=${encodeURIComponent(id)}`),
              onMarkReviewed: markShown,
              onArchive: () => open({ kind: "archive" }),
              onRestore: () => m.restore.mutate({ title: detail.title }),
              onDelete: () => open({ kind: "delete" }),
            }}
          />
        }
        strips={
          <SkillStrips
            {...stripsOf(detail)}
            offerBusy={m.offerInstall.isPending || m.offerReject.isPending}
            onOfferInstall={() => m.offerInstall.mutate(ref)}
            onOfferReject={() => m.offerReject.mutate(ref)}
            onMarkReviewed={markShown}
            onRestore={() => m.restore.mutate({ title: detail.title })}
          />
        }
      >
        {body}
      </SkillPage>
      <SkillPageDialogs
        detail={detail}
        dialog={dialog}
        setDialog={setDialog}
        close={close}
        m={m}
        access={access.data}
        usage={usage.data}
        versions={versions.data}
        viewerId={viewerId}
        onPublished={(reviewId) => go({ tab: "versions", review: reviewId })}
        onDeleted={() => router.push("/skills")}
      />
      {url.review ? (
        <SkillReviewPanel reviewId={url.review} review={review} m={m} onClose={() => go({ review: null })} />
      ) : null}
    </>
  );
}

/** The diff of `?compare=a..b` under the Versions tab (`VersionDiff`, CodeMirror's merge view). */
function CompareDiff({
  skillId,
  compare,
  onClose,
}: {
  skillId: string;
  compare: { from: number; to: number };
  onClose: () => void;
}) {
  const diff = useSkillDiff(skillId, compare.from, compare.to);
  if (!diff.data) return diff.isError ? null : <TabLoading />;
  return <VersionDiffView key={`${compare.from}-${compare.to}`} diff={diff.data} onClose={onClose} />;
}

const VersionDiffView = dynamic<{ diff: SkillDiffView; onClose: () => void }>(
  () => import("./version-diff").then((m) => m.VersionDiff),
  { loading: () => <TabLoading /> },
);

function ruleTargetOf(rule: SkillRuleView): SkillRuleTarget {
  return rule.target.kind === "org" ? { kind: "org" } : { kind: "unit", unitId: rule.target.unitId };
}

/** What the viewer may do with one version (VersionsTab `rows`). The API decides each act again. */
function versionActs(
  detail: SkillDetailView,
  version: SkillVersionView,
  m: Mutations,
  go: Go,
  open: (d: SkillPageDialog) => void,
): VersionActs {
  const maintainer = detail.viewer.maintainer;
  const stable = detail.stable;
  const pending = detail.pendingReview;
  const installed = detail.viewer.state === "installed";
  const ref = { skillId: detail.id, title: detail.title };
  const rollbackVars = m.rollback.variables as { seq?: number } | undefined;
  return {
    canPromote:
      maintainer &&
      detail.scope.kind !== "personal" &&
      version.labels.includes("candidate") &&
      !detail.archived &&
      !pending,
    canRollback: maintainer && !detail.archived && !!stable && version.seq < stable.seq,
    canReview: !!pending && pending.seq === version.seq && pending.mayDecide,
    canPin: installed && detail.viewer.pinnedVersion?.seq !== version.seq,
    canMarkReviewed: maintainer && version.outsideContent && !version.reviewed,
    rollbackBusy: m.rollback.isPending && rollbackVars?.seq === version.seq,
    onPromote: () => open({ kind: "promote", seq: version.seq, version: version.version }),
    onRollback: () => m.rollback.mutate({ skillId: detail.id, seq: version.seq, version: version.version }),
    onReview: () => {
      if (pending) go({ review: pending.reviewId });
    },
    onPin: () =>
      m.pin.mutate({ ...ref, channel: detail.viewer.channel, seq: version.seq, version: version.version }),
    onMarkReviewed: () => open({ kind: "mark-reviewed", seq: version.seq, version: version.version }),
    onViewFiles: () => go({ tab: "files", v: version.seq, path: null }),
    onDownload: () => {
      downloadSkillZip(detail.id, version.seq).catch((err: unknown) =>
        toast.error(skillErrorText(err, DOWNLOAD_FAILED)),
      );
    },
  };
}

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

// ---------------------------------------------------------------- the review sheet (`?review=`)

/** `?review=<id>` opens the review in place; a decision is one call bound to the reviewed manifest's sha. */
function SkillReviewPanel({
  reviewId,
  review,
  m,
  onClose,
}: {
  reviewId: string;
  review: ReturnType<typeof useSkillPageReview>;
  m: Mutations;
  onClose: () => void;
}) {
  const view = review.data ?? null;
  const [loaded, setTexts] = useState<Record<string, ReviewFileText>>({});
  // 07.27-39: the review's details carry every text file (a reviewer may not read a personal skill's files route).
  const inline = reviewFileTextsOf(view);
  const texts: Record<string, ReviewFileText> = { ...loaded };
  for (const [path, text] of Object.entries(inline)) texts[path] = { state: "ready", text };
  const changes = view?.details?.changes;
  const diff = useSkillDiff(view?.skillId ?? null, changes?.base?.seq ?? null, view?.version.seq ?? null);
  const decision = m.decideReview.variables as { outcome?: string } | undefined;
  const busy = m.decideReview.isPending ? (decision?.outcome === "reject" ? "reject" : "approve") : null;

  const loadFile = (path: string) => {
    if (!view || texts[path]) return;
    setTexts((t) => ({ ...t, [path]: { state: "loading" } }));
    readSkillFile(view.skillId, view.version.seq, path).then(
      (file) => setTexts((t) => ({ ...t, [path]: { state: "ready", text: file.text ?? "" } })),
      () => setTexts((t) => ({ ...t, [path]: { state: "error" } })),
    );
  };

  return (
    <SkillReviewSheet
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      review={view}
      state={review.isError ? "error" : view ? "ready" : "loading"}
      busy={busy}
      outcome={reviewOutcomeOf(m.decideReview.error, view ?? undefined)}
      fileTexts={texts}
      onLoadFile={loadFile}
      diff={changes?.base ? (diff.data ?? null) : null}
      onApprove={({ readScripts }) => {
        if (view)
          m.decideReview.mutate({ reviewId, outcome: "approve", readScripts, manifestSha: view.manifestSha });
      }}
      onReject={(reason) => {
        if (view)
          m.decideReview.mutate({ reviewId, outcome: "reject", reason, manifestSha: view.manifestSha });
      }}
      onRetry={() => void review.refetch()}
    />
  );
}

// ---------------------------------------------------------------- Files

/** The folder of a path ("" at the skill's root). */
const folderOf = (path: string | null) => (path?.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** The Files tab: the tree of a version or of the maintainer's working copy, the viewer, the editor and the changes bar. */
function SkillFilesPanel({
  detail,
  versions,
  url,
  go,
  wc,
  canEdit,
  dialog,
  setDialog,
  queryClient,
}: {
  detail: SkillDetailView;
  versions: readonly SkillVersionView[] | undefined;
  url: SkillPageUrlState;
  go: Go;
  wc: WorkingCopy;
  canEdit: boolean;
  dialog: SkillPageDialog;
  setDialog: (d: SkillPageDialog) => void;
  queryClient: QueryClient;
}) {
  const stableSeq = detail.stable?.seq ?? detail.shown.seq;
  const version: SkillFilesVersion = url.v ?? (canEdit ? "working" : stableSeq);
  const tree = useSkillFiles(detail.id, version);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const editing = canEdit && version === "working";
  const changes = wc.data?.files ?? [];
  // Save version's +N −M: each modified text file against the version the copy started from, read while it is open.
  const lineCounts = useWorkingLineCounts(
    detail.id,
    wc.data?.base.seq ?? null,
    changes
      .filter((f) => f.change === "modified" && f.kind === "text")
      .map((f) => ({ path: f.path, sha256: f.sha256 })),
    dialog?.kind === "save-version",
  );

  if (!tree.data || !versions) return <TabLoading />;
  const files = tree.data.files;
  const moved = baseMovedOf(wc.save.error);
  const flagged = changes.filter((f) => f.conflict).map((f) => f.path);
  // The 409's files stand in only until the copy is read again after that Save; from then on its own flags decide, so
  // Keep mine, Use theirs or any later edit that resolves the last one clears the amber bar.
  const readSince = moved !== null && wc.dataUpdatedAt > wc.save.submittedAt;
  const conflictPaths = flagged.length > 0 || readSince ? flagged : (moved?.paths ?? []);
  const baseVersion = wc.data?.base.version ?? detail.shown.version;

  /** Keep mine: the working text over the newest version (`baseSha` = its sha). Use theirs: the newest text. */
  const resolve = async (path: string, keep: "mine" | "theirs") => {
    try {
      const all = await queryClient.fetchQuery(skillVersionsQueryOptions(detail.id));
      const seq = newestSeq(all);
      if (seq === null) return;
      const theirs = await readSkillFile(detail.id, seq, path);
      const text =
        keep === "mine"
          ? ((await readSkillFile(detail.id, "working", path)).text ?? "")
          : (theirs.text ?? "");
      wc.putFile.mutate(
        { path, text, baseSha: theirs.sha256 },
        { onError: (err) => toast.error(skillErrorText(err, FAILED.keep)) },
      );
    } catch (err) {
      toast.error(skillErrorText(err, FAILED.keep));
    }
  };

  const toolbar = editing ? (
    <>
      <NewFileDialog
        open={newFileOpen}
        existingPaths={files.map((f) => f.path)}
        fileCount={files.length}
        onOpenChange={setNewFileOpen}
        onCreate={(path) =>
          wc.putFile.mutate(
            { path, text: "", baseSha: null },
            {
              onSuccess: () => {
                setNewFileOpen(false);
                go({ path });
              },
              onError: (err) => toast.error(skillErrorText(err, FAILED.keep)),
            },
          )
        }
      />
      <UploadFileButton
        folder={folderOf(url.path)}
        totalBytes={files.reduce((n, f) => n + f.bytes, 0)}
        onUpload={(file) => {
          const folder = folderOf(url.path);
          wc.upload.mutate({ file, path: folder ? `${folder}/${file.name}` : file.name });
        }}
      />
    </>
  ) : undefined;

  const footer =
    editing && changes.length > 0 ? (
      <>
        <ChangesBar
          changed={changes.length}
          baseVersion={baseVersion}
          conflicts={
            conflictPaths.length > 0
              ? { savedVersion: moved?.version || baseVersion, paths: conflictPaths }
              : null
          }
          onDiscard={() => setDialog({ kind: "discard" })}
          onSave={() => {
            wc.save.reset();
            setDialog({ kind: "save-version" });
          }}
          onReviewConflicts={() => go({ path: conflictPaths[0] ?? null })}
          onKeepMine={(path) => void resolve(path, "mine")}
          onUseTheirs={(path) => void resolve(path, "theirs")}
        />
        <DiscardChangesDialog
          open={dialog?.kind === "discard"}
          baseVersion={baseVersion}
          changed={changes.length}
          onKeep={() => setDialog(null)}
          onDiscard={() => wc.discard.mutate(undefined, { onSettled: () => setDialog(null) })}
        />
        {dialog?.kind === "save-version" ? (
          <SaveVersionDialog
            open
            title={detail.title}
            baseVersion={baseVersion}
            firstVersion={false}
            scope={detail.scope.kind}
            sharedInstalls={0}
            candidateNote={
              detail.scope.kind === "personal" ? undefined : { stable: detail.stable?.version ?? baseVersion }
            }
            files={changes.map((f) => ({
              path: f.path,
              added: lineCounts.get(f.path)?.added ?? null,
              removed: lineCounts.get(f.path)?.removed ?? null,
              status: f.change,
            }))}
            pending={wc.save.isPending}
            blocked={blockedFindings(wc.save.error)}
            capRefusal={saveCapRefusal(wc.save.error)}
            error={saveError(wc.save.error)}
            onConfirm={({ bump, changelog }) =>
              wc.save.mutate(
                { bump, changelog },
                {
                  onSuccess: () => setDialog(null),
                  onError: (err) => {
                    if (baseMovedOf(err)) setDialog(null);
                  },
                },
              )
            }
            onOpenFinding={(path) => {
              setDialog(null);
              go({ path });
            }}
            onClose={() => setDialog(null)}
          />
        ) : null}
      </>
    ) : undefined;

  return (
    <FilesTab
      title={detail.title}
      tree={tree.data}
      versions={versions}
      selectedVersion={version}
      workingCopy={canEdit ? { changed: changes.length } : null}
      canEdit={canEdit}
      readOnly={detail.scope.kind === "ocw"}
      selectedPath={url.path}
      onVersion={(next) => go({ v: next === "working" ? null : next, path: null })}
      onOpen={(path) => go({ path })}
      onCloseFile={() => go({ path: null })}
      toolbarActions={toolbar}
      renderViewer={(path) => (
        <SkillFileViewer
          key={`${version}:${path}`}
          skillId={detail.id}
          title={detail.title}
          version={version}
          path={path}
          canEdit={canEdit}
          existingPaths={files.map((f) => f.path)}
          wc={wc}
          queryClient={queryClient}
          onClose={() => go({ path: null })}
          onMoved={(to) => go({ path: to })}
        />
      )}
      footer={footer}
    />
  );
}

function saveCapRefusal(err: unknown): "skill_version_cap" | "skill_cap_reached" | "too_big" | null {
  if (!isApiError(err)) return null;
  if (err.code === "skill_version_cap" || err.code === "skill_cap_reached") return err.code;
  return null;
}

function saveError(err: unknown): string | null {
  if (!err || baseMovedOf(err) || blockedFindings(err) || saveCapRefusal(err)) return null;
  return skillErrorText(err, FAILED.saveVersion);
}

/** One file of the tree in the 07.25 viewer: Keep change on the maintainer's working copy, read only elsewhere. */
function SkillFileViewer({
  skillId,
  title,
  version,
  path,
  canEdit,
  existingPaths,
  wc,
  queryClient,
  onClose,
  onMoved,
}: {
  skillId: string;
  title: string;
  version: SkillFilesVersion;
  path: string;
  canEdit: boolean;
  existingPaths: readonly string[];
  wc: WorkingCopy;
  queryClient: QueryClient;
  onClose: () => void;
  onMoved: (path: string | null) => void;
}) {
  const file = useSkillFile(skillId, version, path);
  if (!file.data) return <TabLoading />;
  const source = skillFileSource({ skillId, title, version, file: file.data, canEdit });
  const name = source.item.name;
  const adapters =
    canEdit && version === "working" && file.data.kind === "text"
      ? { edit: skillFileAdapter({ skillId, path, name, queryClient }) }
      : {};
  return (
    <FileViewer
      source={source}
      adapters={adapters}
      host="files"
      onClose={onClose}
      menu={(trigger) => (
        <SkillFileMenu
          trigger={trigger}
          source={source}
          path={path}
          existingPaths={existingPaths}
          wc={wc}
          onMoved={onMoved}
        />
      )}
    />
  );
}

/** A skill file's ⋯ menu (`fileActions` on the `skill` host): Download, Copy path, and on the working copy Rename…, Delete…. */
function SkillFileMenu({
  trigger,
  source,
  path,
  existingPaths,
  wc,
  onMoved,
}: {
  trigger: ReactElement;
  source: FileSource<SkillFileLocator>;
  path: string;
  existingPaths: readonly string[];
  wc: WorkingCopy;
  onMoved: (path: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { item } = source;
  const actions = fileActions(item, viewerActionContext("skill"));
  const folder = folderOf(path);
  const others = existingPaths.filter((p) => p !== path);

  const download = () => {
    source.readBytes().then(
      (blob) => saveBlob(blob, item.name),
      (err: unknown) => toast.error(skillErrorText(err, "Couldn't download the file. Try again.")),
    );
  };
  const run: Record<string, () => void> = {
    download,
    "copy-path": () => copyText(path, "Path copied.", "Couldn't copy the path."),
    rename: () => setRenaming(true),
    delete: () => setDeleting(true),
  };
  const ICONS: Record<string, ReactNode> = {
    download: <Download />,
    "copy-path": <Copy />,
    rename: <Pencil />,
    delete: <Trash2 />,
  };
  const LABELS: Record<string, string> = {
    download: "Download",
    "copy-path": "Copy path",
    rename: "Rename…",
    delete: "Delete…",
  };

  return (
    <>
      <AiChatMenu
        title={item.name}
        open={open}
        onOpenChange={setOpen}
        testId="skill-file-menu"
        trigger={trigger}
      >
        {actions.map((a) => (
          <Fragment key={a.id}>
            {a.id === "rename" ? <AiChatMenuSeparator /> : null}
            <AiChatMenuItem
              icon={ICONS[a.id]}
              testId={`skill-file-${a.id}`}
              variant={a.id === "delete" && a.enabled ? "destructive" : "default"}
              disabled={!a.enabled}
              description={a.enabled ? null : (a.reason ?? null)}
              onSelect={() => {
                setOpen(false);
                run[a.id]?.();
              }}
            >
              {LABELS[a.id] ?? a.id}
            </AiChatMenuItem>
          </Fragment>
        ))}
      </AiChatMenu>
      <RenameFileDialog
        open={renaming}
        name={item.name}
        validate={(name) => {
          const to = folder ? `${folder}/${name}` : name;
          return name === item.name ? null : validateNewPath(to, others, others.length + 1);
        }}
        onSubmit={async (name) => {
          const to = normalizeNewPath(folder ? `${folder}/${name}` : name);
          if (to !== path) await wc.rename.mutateAsync({ from: path, to });
          setRenaming(false);
          onMoved(to);
        }}
        onOpenChange={setRenaming}
      />
      <SkillConfirmDialog
        open={deleting}
        testId="skill-file-delete-dialog"
        confirmTestId="skill-file-delete-confirm"
        title={`Delete “${item.name}” from your working copy?`}
        body="You can get it back by discarding your changes."
        confirmLabel="Delete"
        confirmVariant="destructive"
        pending={wc.deleteFile.isPending}
        error={dialogError(wc.deleteFile.error, FAILED.deleteFile)}
        onConfirm={() =>
          wc.deleteFile.mutate(
            { path },
            {
              onSuccess: () => {
                setDeleting(false);
                onMoved(null);
              },
            },
          )
        }
        onOpenChange={setDeleting}
      />
    </>
  );
}

// ---------------------------------------------------------------- the page's dialogs

function unitNameOf(access: SkillAccessView | undefined, target: SkillRuleTarget): string {
  if (target.kind === "org") return "the company";
  return access?.enforceTargets.units.find((u) => u.id === target.unitId)?.name ?? "the team";
}

/** Share, Require, Stop requiring, Publish, Promote, Archive, Delete and Mark as reviewed: one call each, on confirm. */
function SkillPageDialogs({
  detail,
  dialog,
  setDialog,
  close,
  m,
  access,
  usage,
  versions,
  viewerId,
  onPublished,
  onDeleted,
}: {
  detail: SkillDetailView;
  dialog: SkillPageDialog;
  setDialog: (d: SkillPageDialog) => void;
  close: () => void;
  m: Mutations;
  access: SkillAccessView | undefined;
  usage: SkillUsageView | undefined;
  versions: readonly SkillVersionView[] | undefined;
  viewerId: string | null;
  onPublished: (reviewId: string) => void;
  onDeleted: () => void;
}) {
  const requireTarget = dialog?.kind === "require" ? (dialog.target ?? null) : null;
  const impact = useSkillRuleImpact(detail.id, requireTarget ? ruleTargetKey(requireTarget) : null);
  const title = detail.title;
  const stable = detail.stable;
  const stableRow = versions?.find((v) => v.seq === stable?.seq);
  const flagged = !!stableRow && stableRow.outsideContent && !stableRow.reviewed;
  const onOpenChange = (o: boolean) => {
    if (!o) close();
  };

  switch (dialog?.kind) {
    case "share":
      return (
        <ShareSkillDialog
          detail={detail}
          grants={access?.grants ?? []}
          flagged={flagged}
          viewerId={viewerId}
          m={m}
          close={close}
          onMarkReviewed={() => {
            if (stable) setDialog({ kind: "mark-reviewed", seq: stable.seq, version: stable.version });
          }}
        />
      );
    case "require": {
      if (!stable || !access) return null;
      const rule = dialog.rule;
      const impactView = impact.data;
      return (
        <RequireDialog
          open
          title={title}
          mode={rule ? "edit" : "create"}
          targets={{
            company: access.enforceTargets.org,
            units: access.enforceTargets.units.map((u) => ({
              id: u.id,
              name: u.name,
              kind: u.kind,
              disabledReason: u.readable ? undefined : "unreadable",
            })),
          }}
          stableVersion={{ seq: stable.seq, version: stable.version }}
          initial={
            rule
              ? {
                  target: ruleTargetOf(rule),
                  version: rule.pinned?.seq ?? "stable",
                  keptVersion: rule.pinned?.version,
                }
              : undefined
          }
          impact={
            impactView
              ? {
                  state: "ready",
                  count: impactView.people,
                  unitName: requireTarget?.kind === "unit" ? unitNameOf(access, requireTarget) : null,
                }
              : { state: "loading" }
          }
          flagged={flagged}
          pending={m.require.isPending || m.updateRule.isPending}
          refusal={requireRefusal(m.require.error ?? m.updateRule.error, access, requireTarget)}
          onTarget={(target) => setDialog({ ...dialog, target })}
          onConfirm={({ target, version }) => {
            if (rule) m.updateRule.mutate({ ruleId: rule.id, version }, { onSuccess: close });
            else
              m.require.mutate(
                { target, version, title, unit: unitNameOf(access, target) },
                { onSuccess: close },
              );
          }}
          onOpenChange={onOpenChange}
        />
      );
    }
    case "stop-rule": {
      const unit = dialog.rule.target.kind === "org" ? null : dialog.rule.target.unitName;
      return (
        <StopRequiringDialog
          open
          title={title}
          unitName={unit}
          pending={m.stopRule.isPending}
          error={dialogError(m.stopRule.error, FAILED.stopRule)}
          onConfirm={() =>
            m.stopRule.mutate(
              { ruleId: dialog.rule.id, title, unit: unit ?? "the company" },
              { onSuccess: close },
            )
          }
          onOpenChange={onOpenChange}
        />
      );
    }
    case "publish":
    case "promote": {
      const promote = dialog.kind === "promote";
      const seq = promote ? dialog.seq : stable?.seq;
      const version = promote ? dialog.version : stable?.version;
      if (!seq || !version) return null;
      const row = versions?.find((v) => v.seq === seq);
      const units = access?.publishTargets.units ?? [];
      const mutation = promote ? m.promote : m.publish;
      // 07.27-39 (§ 6.1): the chosen target's reviewers, name clash and the stable version's scan.
      const publishTarget = promote ? null : (dialog.target ?? firstPublishTarget(access?.publishTargets));
      const publishChecks = publishChecksOf(access, publishTarget, detail.name);
      return (
        <PublishDialog
          open
          mode={dialog.kind}
          title={title}
          version={version}
          scopeWords={
            promote
              ? scopeWords(detail.scope.kind, {
                  unitName: detail.scope.unitName,
                  projectName: detail.scope.projectName,
                }).chip
              : undefined
          }
          targets={
            promote
              ? undefined
              : {
                  units: units
                    .filter((u) => u.kind !== "project")
                    .map((u) => ({ id: u.id, name: u.name, kind: u.kind })),
                  projects: units
                    .filter((u) => u.kind === "project")
                    .map((u) => ({ id: u.id, name: u.name })),
                  company: access?.publishTargets.org ?? false,
                }
          }
          checks={{
            blocking: Math.max(row?.findings.block ?? 0, promote ? 0 : publishChecks.blocking),
            warnings: promote ? [] : publishChecks.warnings,
            outside: !!row && row.outsideContent && !row.reviewed,
            nameClash: promote ? null : publishChecks.nameClash,
          }}
          reviewers={
            promote
              ? { count: access?.reviewers ?? 0, selfOnly: access?.reviewersSelfOnly ?? false }
              : publishChecks.reviewers
          }
          onTarget={promote ? undefined : (target) => setDialog({ kind: "publish", target })}
          pending={mutation.isPending}
          error={dialogError(mutation.error, FAILED.publish)}
          onSend={(target) => {
            const done = {
              onSuccess: (r: SkillReviewStarted) => {
                close();
                if (r.selfReview) onPublished(r.reviewId);
              },
            };
            if (promote) m.promote.mutate({ seq }, done);
            else if (target) m.publish.mutate({ target, seq }, done);
          }}
          onOpenChange={onOpenChange}
        />
      );
    }
    case "archive":
      return (
        <ArchiveDialog
          open
          title={title}
          people={usage?.installedBy ?? 0}
          bots={usage?.installedOnBots ?? 0}
          pending={m.archive.isPending}
          error={dialogError(m.archive.error, FAILED.archive)}
          onConfirm={() => m.archive.mutate({ title }, { onSuccess: close })}
          onOpenChange={onOpenChange}
        />
      );
    case "delete":
      return (
        <DeleteSkillDialog
          open
          title={title}
          pending={m.remove.isPending}
          error={dialogError(m.remove.error, FAILED.delete)}
          onConfirm={() =>
            m.remove.mutate(
              { title },
              {
                onSuccess: () => {
                  close();
                  onDeleted();
                },
              },
            )
          }
          onOpenChange={onOpenChange}
        />
      );
    case "mark-reviewed":
      return (
        <MarkSkillReviewedDialog
          open
          title={title}
          version={dialog.version}
          pending={m.markReviewed.isPending}
          error={dialogError(m.markReviewed.error, FAILED.markReviewed)}
          onConfirm={() => m.markReviewed.mutate({ seq: dialog.seq }, { onSuccess: close })}
          onOpenChange={onOpenChange}
        />
      );
    default:
      return null;
  }
}

/** Share…: people and teams found by name (the people and team lists load only while it is open), one share call. */
function ShareSkillDialog({
  detail,
  grants,
  flagged,
  viewerId,
  m,
  close,
  onMarkReviewed,
}: {
  detail: SkillDetailView;
  grants: SkillAccessView["grants"];
  flagged: boolean;
  viewerId: string | null;
  m: Mutations;
  close: () => void;
  onMarkReviewed: () => void;
}) {
  const [query, setQuery] = useState("");
  const members = useMembers();
  const units = useUnits();
  const q = query.trim().toLowerCase();
  const people: ShareCandidate[] = q
    ? (members.data?.members ?? [])
        .filter((p) => p.userId !== viewerId && p.displayName.toLowerCase().includes(q))
        .slice(0, 20)
        .map((p) => ({ kind: "user", id: p.userId, name: p.displayName, avatarUrl: p.avatarUrl ?? null }))
    : [];
  const teams: ShareCandidate[] = q
    ? (units.data?.units ?? [])
        .filter((u) => u.name.toLowerCase().includes(q))
        .slice(0, 20)
        .map((u) => ({ kind: "unit", id: u.id, name: u.name, memberCount: u.memberCount, unitKind: u.kind }))
    : [];
  return (
    <ShareDialog
      open
      title={detail.title}
      flagged={flagged}
      grantCount={grants.length}
      search={{
        q: query,
        onQuery: setQuery,
        results: [...people, ...teams],
        searching: !!q && (members.isPending || units.isPending),
      }}
      sharedKeys={grants.map((g) => `${g.kind}:${g.grantee.id}`)}
      sharedRows={grants.map((g) => (
        <GrantRow
          key={g.id}
          grant={g}
          isOwner={!!detail.owner && detail.owner.id === viewerId}
          onLevel={(level) => m.updateGrant.mutate({ grantId: g.id, level })}
          onRemove={() => m.unshare.mutate({ grantId: g.id, name: g.grantee.name })}
        />
      ))}
      pending={m.share.isPending}
      error={dialogError(m.share.error, FAILED.share)}
      onShare={(next) => m.share.mutate(next, { onSuccess: close })}
      onMarkReviewed={onMarkReviewed}
      onOpenChange={(o) => {
        if (!o) close();
      }}
    />
  );
}

function requireRefusal(
  err: unknown,
  access: SkillAccessView,
  target: SkillRuleTarget | null,
): { code: string; unitName?: string | null } | null {
  if (!err) return null;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return { code: "offline" };
  if (!isApiError(err)) return { code: "failed" };
  if (err.status === 403) return { code: "not_allowed" };
  return { code: err.code, unitName: target ? unitNameOf(access, target) : null };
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
  const tree: SkillFileTreeView = {
    source: { kind: "version", seq: 1 },
    files: detail.files.map((path) => ({
      path,
      kind: "text",
      bytes: 0,
      sha256: "0".repeat(64),
      change: "none",
    })),
  };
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
      {url.tab === "files" ? (
        <FilesTab
          title={detail.title}
          tree={tree}
          versions={[]}
          selectedVersion={1}
          canEdit={false}
          selectedPath={url.path}
          onVersion={noop}
          onOpen={(path) => go({ path })}
          onCloseFile={() => go({ path: null })}
          renderViewer={(path) =>
            path === "SKILL.md" ? (
              <div className="px-4 py-4 sm:px-6">
                <Markdown text={detail.body} variant="document" headingLevel={2} />
              </div>
            ) : (
              <p className="px-4 py-6 text-[13px] text-muted-foreground sm:px-6">
                Agents read this file when they use the skill.
              </p>
            )
          }
        />
      ) : (
        <OverviewTab body={detail.body} skillId={detail.name} builtin facts={factsOf(detail)} />
      )}
    </SkillPage>
  );
}

// ---------------------------------------------------------------- /skills/new

/** A draft card's fields as the New skill form's prefill (an update draft opens on its skill's page instead). */
function prefillOf(draft: SkillDraftCardView): NewSkillPrefill {
  return {
    draftId: draft.draftId,
    name: draft.name,
    title: draft.title,
    description: draft.description,
    body: draft.body,
    tainted: draft.outsideContent,
    // The strip's agent and chat (UI-SPEC § 3), as the draft's view names them; never invented.
    agentName: draft.source?.agentName ?? null,
    chatTitle: draft.source?.chatTitle ?? null,
  };
}

/** The form's refusal from the create call's error (findings for a 422 `skill_blocked`). */
function createRefusal(err: unknown): NewSkillPageProps["refusal"] {
  if (!err) return null;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return { code: "offline" };
  if (!isApiError(err)) return { code: "failed" };
  if (err.isNetwork) return { code: "offline" };
  const findings = blockedFindings(err);
  return findings ? { code: err.code, findings } : { code: err.code };
}

/** `/skills/new?draft=<id>`: a new personal skill, optionally from an agent's draft (D-13). */
export function NewSkillContainer() {
  const router = useRouter();
  const params = useSearchParams();
  const raw = params.get("draft");
  const draftId = raw !== null && Id.safeParse(raw).success ? raw : null;
  const draft = useSkillDraftPrefill(draftId);
  const canCreate = useGrain("skill.create") !== "off";
  const m = useSkillMutations(null);

  if (draftId && !draft.data && !draft.isError) return <TabLoading />;
  const prefill = draft.data?.mode === "new" ? prefillOf(draft.data) : undefined;
  return (
    <NewSkillPage
      key={prefill?.draftId ?? "blank"}
      prefill={prefill}
      canCreate={canCreate}
      pending={m.create.isPending}
      refusal={createRefusal(m.create.error)}
      onCreate={(request) =>
        m.create.mutate(prefill ? { ...request, draftId: prefill.draftId } : request, {
          onSuccess: (created: { skillId: string }) =>
            router.push(`/skills/${encodeURIComponent(created.skillId)}`),
        })
      }
      onCancel={() => router.push("/skills")}
      onImport={() => router.push("/skills/import")}
    />
  );
}

// ---------------------------------------------------------------- /skills/import

type ImportRefusal = { code: ImportSkillsRefusalCode; size?: number; host?: string };

function importRefusalOf(err: unknown, file?: File): ImportRefusal {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return { code: "offline" };
  if (!isApiError(err) || err.isNetwork) return { code: "failed" };
  const code = (SKILL_IMPORT_REFUSAL_CODES as readonly string[]).includes(err.code)
    ? (err.code as SkillImportRefusalCode)
    : "failed";
  const host = (err.details as { host?: unknown } | null)?.host;
  return { code, size: file?.size, host: typeof host === "string" ? host : undefined };
}

/** The import page's phase from the polled view (or the local upload). */
function importPhase(
  view: SkillImportView | undefined,
  uploading: boolean,
  refused: boolean,
): ImportSkillsPhase {
  if (uploading) return "uploading";
  if (refused) return "refused";
  if (!view) return "choose";
  switch (view.status) {
    case "uploading":
    case "parsing":
      return "reading";
    case "ready":
      return "preview";
    case "applied":
      return "result";
    case "failed":
    case "expired":
      return "refused";
    default:
      return "choose";
  }
}

/** What the preview starts with chosen: every importable skill (and the update's target). */
function initialSelection(view: SkillImportView, updateSkillId: string | null): Set<string> {
  return new Set(
    view.skills
      .filter(
        (s) =>
          s.status === "ok" ||
          s.status === "warnings" ||
          (!!updateSkillId && s.status === "conflict" && s.conflictSkillId === updateSkillId),
      )
      .map((s) => s.name),
  );
}

/** `/skills/import?id=<importId>&update=<skillId>`: a ZIP (preselected) or a Git repository into a scanned preview. */
export function ImportSkillsContainer(): ReactNode {
  const router = useRouter();
  const params = useSearchParams();
  const idOf = (key: string) => {
    const value = params.get(key);
    return value !== null && Id.safeParse(value).success ? value : null;
  };
  const importId = idOf("id");
  const updateId = idOf("update");
  const [source, setSource] = useState<"zip" | "git">("zip");
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [upload, setUpload] = useState<{ name: string; progress: number; abort: AbortController } | null>(
    null,
  );
  const [refusal, setRefusal] = useState<ImportRefusal | null>(null);
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const today = useSkillImportsToday();
  const view = useSkillImportView(importId).data;
  const target = useSkill(updateId);
  const acts = useSkillImport();

  const goTo = (id: string | null) => {
    const next = new URLSearchParams();
    if (id) next.set("id", id);
    if (updateId) next.set("update", updateId);
    const s = next.toString();
    router.replace(s ? `/skills/import?${s}` : "/skills/import", { scroll: false });
  };

  const onFile = (file: File) => {
    setRefusal(null);
    const maxBytes = today.data?.maxBytes;
    if (typeof maxBytes === "number" && file.size > maxBytes) {
      setRefusal({ code: "too_large", size: file.size });
      return;
    }
    const abort = new AbortController();
    setUpload({ name: file.name, progress: 0, abort });
    acts.startZip.mutate(
      {
        file,
        updateSkillId: updateId,
        signal: abort.signal,
        onProgress: (progress) => setUpload((u) => (u ? { ...u, progress } : u)),
      },
      {
        onSuccess: (started) => {
          setSelected(null);
          goTo(started.id);
        },
        onError: (err) => {
          if (!(err instanceof DOMException && err.name === "AbortError"))
            setRefusal(importRefusalOf(err, file));
        },
        onSettled: () => setUpload(null),
      },
    );
  };

  const onRead = () => {
    setRefusal(null);
    acts.startGit.mutate(
      { url: gitUrl.trim(), ref: gitRef.trim() || undefined, updateSkillId: updateId },
      {
        onSuccess: (started) => {
          setSelected(null);
          goTo(started.importId);
        },
        onError: (err) => setRefusal(importRefusalOf(err)),
      },
    );
  };

  const phase = importPhase(view, !!upload, !!refusal);
  const shownRefusal: ImportRefusal | undefined =
    refusal ?? (view && phase === "refused" ? { code: view.refusal ?? "failed" } : undefined);
  const chosen = selected ?? (view ? initialSelection(view, updateId) : new Set<string>());
  const updateTarget = updateId && target.data ? { id: updateId, name: target.data.name } : null;
  const host = view?.origin?.host ?? view?.origin?.filename ?? "";

  let children: ReactNode = null;
  if (view && phase === "preview") {
    children = (
      <ImportSkillsPreview
        view={view}
        selected={chosen}
        onToggle={(name, on) => {
          const next = new Set(chosen);
          if (on) next.add(name);
          else next.delete(name);
          setSelected(next);
        }}
        onApply={() => {
          if (!view.previewHash) return;
          acts.apply.mutate(
            { importId: view.id, names: [...chosen], previewHash: view.previewHash },
            { onError: (err) => setRefusal(importRefusalOf(err)) },
          );
        }}
        onDiscard={() => acts.discard.mutate({ importId: view.id }, { onSuccess: () => goTo(null) })}
        room={null}
        updateTarget={updateTarget}
        busy={acts.apply.isPending || acts.discard.isPending}
      />
    );
  } else if (view && phase === "result") {
    const applied = view.skills.flatMap((s) =>
      s.appliedSkillId ? [{ id: s.appliedSkillId, title: s.title }] : [],
    );
    children = (
      <ImportSkillsResult
        skills={applied}
        update={
          view.updateSkillId && target.data
            ? { version: target.data.stable?.version ?? "", title: target.data.title, host }
            : null
        }
      />
    );
  }

  return (
    <ImportSkillsPage
      source={source}
      onSourceChange={setSource}
      allowedHosts={today.data?.allowedHosts ?? []}
      today={today.data ? { count: today.data.count, limit: today.data.limit } : null}
      maxBytes={today.data ? today.data.maxBytes : undefined}
      phase={phase}
      fileName={upload?.name}
      progress={upload?.progress}
      readingLabel={
        view?.origin?.host ? [view.origin.host, view.origin.path].filter(Boolean).join("/") : undefined
      }
      refusal={shownRefusal}
      url={gitUrl}
      onUrlChange={setGitUrl}
      gitRef={gitRef}
      onRefChange={setGitRef}
      onFile={onFile}
      onRead={onRead}
      onCancel={() => upload?.abort.abort()}
      onRetry={() => {
        setRefusal(null);
        setSelected(null);
        goTo(null);
      }}
      busy={acts.startZip.isPending || acts.startGit.isPending}
    >
      {children}
    </ImportSkillsPage>
  );
}
