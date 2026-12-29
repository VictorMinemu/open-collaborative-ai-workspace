"use client";

import {
  ApplySkillImportResponse,
  BuiltinSkillView,
  type CreateSkillRequest,
  Id,
  InstallSkillPackResponse,
  type PatchInstallRequest,
  type PublishSkillRequest,
  RequireSkillPackResponse,
  type ReviewDecisionRequest,
  type SaveVersionRequest,
  type ShareSkillRequest,
  SkillAccessView,
  type SkillChannel,
  SkillDetailView,
  SkillDiffView,
  SkillDraftCardView,
  SkillFileContentView,
  SkillFileTreeView,
  type SkillGrantLevel,
  SkillGrantView,
  type SkillImportStatus,
  SkillImportView,
  type SkillListGroup,
  SkillListResponse,
  type SkillListTab,
  SkillPackDetailResponse,
  SkillPackListResponse,
  type SkillPublishTarget,
  SkillReviewStarted,
  SkillReviewView,
  SkillRowViewer,
  SkillRuleImpactView,
  type SkillRuleTarget,
  SkillRuleView,
  SkillUsageView,
  SkillVersionView,
  STORE_SKILL_LIMITS,
  UninstallSkillPackResponse,
  viewerKindOf,
  WorkingCopyView,
} from "@ocw/contracts";
import {
  MutationObserver,
  type MutationOptions,
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ApiRequestError, api, bareResponseError, isApiError, type Schema } from "./api";
import { getRuntimeConfig } from "./config";
import type { FileItem } from "./file-actions";
import { type SkillFileLocator, skillFileRef } from "./file-refs";
import type { FileSource } from "./file-source";
import { uploadImportFile } from "./import-queries";
import { useDebounced } from "./search-queries";
import { channelToast, GENERIC_REFUSAL, OFFLINE_SENTENCE, refusalText } from "./skills-model";
import { installedTransfer, workspaceFetch } from "./workspace-transfer";

/**
 * The Skills section's data (07.27 D-13, D-15, D-16, D-17, D-36, D-60, D-62; UI-SPEC R1, R3-R13, CD-1, CD-6, CD-10):
 * the five tabs, one skill's page (detail, versions, files, diff, usage, access, the working copy, rule impact), a
 * review, a draft, an import, and every act on them. Every answer is parsed with its plan 01 schema; every act is one
 * API call the server decides again (hiding a control is cosmetic). 4xx answers are decisions and never retried.
 *
 * Keys: everything lives under `["skills", …]` so a resync refreshes it in one call (`onSkillsResync`), and every key
 * of one skill starts with `skillQueryKeys.skill(id)`, so `skill.updated { skillId }` refreshes that skill's page whole
 * (realtime.tsx writes the same keys as literals; skills-queries.test.ts holds them equal).
 */

export type SkillFilesVersion = number | "working";

export const skillQueryKeys = {
  all: ["skills"] as const,
  lists: ["skills", "list"] as const,
  list: (tab: SkillListTab, q: string) => ["skills", "list", tab, q] as const,
  builtin: (name: string) => ["skills", "builtin", name] as const,
  skill: (id: string) => ["skills", "skill", id] as const,
  detail: (id: string, v: number | null = null) => ["skills", "skill", id, "detail", v] as const,
  versions: (id: string) => ["skills", "skill", id, "versions"] as const,
  files: (id: string, version: SkillFilesVersion) =>
    ["skills", "skill", id, "files", String(version)] as const,
  file: (id: string, version: SkillFilesVersion, path: string) =>
    ["skills", "skill", id, "file", String(version), path] as const,
  diff: (id: string, from: number, to: number) => ["skills", "skill", id, "diff", from, to] as const,
  usage: (id: string) => ["skills", "skill", id, "usage"] as const,
  access: (id: string) => ["skills", "skill", id, "access"] as const,
  working: (id: string) => ["skills", "skill", id, "working"] as const,
  ruleImpact: (id: string, target: string) => ["skills", "skill", id, "rule-impact", target] as const,
  review: (reviewId: string) => ["skills", "review", reviewId] as const,
  import: (importId: string) => ["skills", "import", importId] as const,
  importsToday: ["skills", "imports-today"] as const,
  draft: (draftId: string) => ["skills", "draft", draftId] as const,
  /**
   * 07.45-15 (D-18, D-19): the packs live under `lists`, since their counts follow the viewer's installs: every
   * `skill.updated` frame and every install act already refreshes `lists`, and with it the pack grid and pages.
   */
  packList: (q: string) => ["skills", "list", "packs", q] as const,
  pack: (packId: string) => ["skills", "list", "pack", packId] as const,
};

const enc = encodeURIComponent;
const base = (skillId: string) => `/api/v1/skills/${enc(skillId)}`;
/** A path inside a skill, encoded per segment (the `/` separators stay). */
export const encodeSkillPath = (path: string) => path.split("/").map(enc).join("/");

/** 4xx answers are decisions (404 = missing or not readable), never retried. */
export function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** A JSON array of one contract schema. */
export function arrayOf<T>(schema: Schema<T>): Schema<T[]> {
  return {
    parse(data: unknown): T[] {
      if (!Array.isArray(data)) throw new Error("not an array");
      return data.map((item) => schema.parse(item));
    },
  };
}

const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/**
 * The words of a failed act: the UI-SPEC refusal for a code the server answered with (`refusalText`, filled with
 * `vars`), the offline sentence when the browser is offline, else the act's own "Couldn't …" sentence.
 */
export function skillErrorText(
  err: unknown,
  couldnt: string,
  vars: Readonly<Record<string, string | number | null | undefined>> = {},
): string {
  if (isOffline()) return OFFLINE_SENTENCE;
  if (!isApiError(err) || err.isNetwork || err.status >= 500) return couldnt;
  const text = refusalText(err.code, vars);
  return text === GENERIC_REFUSAL ? couldnt : text;
}

/** `error.details` as an object, when the API sent one. */
function detailsOf(err: unknown): Record<string, unknown> | null {
  if (!isApiError(err)) return null;
  const d = err.details;
  return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : null;
}

// ---------------------------------------------------------------- reads

/** Phase 07.27 CD-10: the search reaches the server only on Explore (200 ms debounce); the other tabs filter locally. */
export const SKILLS_SEARCH_DEBOUNCE_MS = 200;

function listUrl(tab: SkillListTab, q: string, cursor?: string): string {
  const params = new URLSearchParams({ tab });
  if (q) params.set("q", q);
  if (cursor) params.set("cursor", cursor);
  return `/api/v1/skills?${params}`;
}

/** The query (`q`, at most 100 characters) the server gets for a tab: only Explore searches on the server. */
export function serverQuery(tab: SkillListTab, q: string): string {
  return tab === "explore" ? q.trim().slice(0, 100) : "";
}

/**
 * One tab of the Skills section (`GET /skills?tab=&q=`): the server's groups in its order. `showMore(groupKey)` fetches
 * that group's next page with its own cursor and appends the rows to the cached answer (a refetch starts over).
 */
export function useSkills({ tab, q }: { tab: SkillListTab; q: string }) {
  const qc = useQueryClient();
  const debounced = useDebounced(serverQuery(tab, q), SKILLS_SEARCH_DEBOUNCE_MS);
  const serverQ = tab === "explore" ? debounced : "";
  const key = skillQueryKeys.list(tab, serverQ);
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.get(listUrl(tab, serverQ), { schema: SkillListResponse, signal }),
    retry: noRetryOn4xx,
  });
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  const showMore = async (groupKey: string): Promise<void> => {
    const group = query.data?.groups.find((g) => g.key === groupKey);
    if (!group?.cursor || loadingMore) return;
    setLoadingMore(groupKey);
    try {
      const page = await api.get(listUrl(tab, serverQ, group.cursor), { schema: SkillListResponse });
      const next = page.groups.find((g) => g.key === groupKey);
      qc.setQueryData<SkillListResponse>(key, (old) =>
        old
          ? { ...old, groups: old.groups.map((g) => (g.key === groupKey ? appendGroup(g, next) : g)) }
          : old,
      );
    } catch (err) {
      toast.error(skillErrorText(err, "Couldn't load skills."));
    } finally {
      setLoadingMore(null);
    }
  };
  return { ...query, groups: query.data?.groups ?? [], showMore, loadingMore };
}

function appendGroup(group: SkillListGroup, next: SkillListGroup | undefined): SkillListGroup {
  if (!next) return { ...group, cursor: undefined };
  const seen = new Set(group.rows.map((r) => r.id ?? `builtin:${r.name}`));
  const rows = [...group.rows, ...next.rows.filter((r) => !seen.has(r.id ?? `builtin:${r.name}`))];
  return { ...group, rows, cursor: next.cursor };
}

export function useBuiltinSkill(name: string | null) {
  return useQuery({
    queryKey: skillQueryKeys.builtin(name ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/skills/builtin/${enc(name ?? "")}`, { schema: BuiltinSkillView, signal }),
    enabled: !!name,
    retry: noRetryOn4xx,
  });
}

/** `GET /skills/:id?v=`: the page of one skill (`v` = a saved version to show; null = what the viewer runs). */
export function useSkill(skillId: string | null, v: number | null = null) {
  return useQuery({
    queryKey: skillQueryKeys.detail(skillId ?? "", v),
    queryFn: ({ signal }) =>
      api.get(`${base(skillId ?? "")}${v ? `?v=${v}` : ""}`, { schema: SkillDetailView, signal }),
    enabled: !!skillId,
    retry: noRetryOn4xx,
  });
}

export function skillVersionsQueryOptions(skillId: string) {
  return {
    queryKey: skillQueryKeys.versions(skillId),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.get(`${base(skillId)}/versions`, { schema: arrayOf(SkillVersionView), signal }),
    retry: noRetryOn4xx,
  };
}

export function useSkillVersions(skillId: string | null, enabled = true) {
  return useQuery({ ...skillVersionsQueryOptions(skillId ?? ""), enabled: enabled && !!skillId });
}

/** The newest version's seq (versions come newest first, but the order is not trusted). */
export function newestSeq(versions: readonly SkillVersionView[]): number | null {
  return versions.reduce<number | null>((n, v) => (n === null || v.seq > n ? v.seq : n), null);
}

/** `GET /skills/:id/versions/:seq|working/files`: one tree (the working copy only for maintainers). */
export function useSkillFiles(skillId: string | null, version: SkillFilesVersion | null) {
  return useQuery({
    queryKey: skillQueryKeys.files(skillId ?? "", version ?? "working"),
    queryFn: ({ signal }) =>
      api.get(`${base(skillId ?? "")}/versions/${version}/files`, { schema: SkillFileTreeView, signal }),
    enabled: !!skillId && version !== null,
    retry: noRetryOn4xx,
  });
}

/** One file of a version or of the working copy (text whole up to 256 KiB, a binary's short-lived download URL). */
export function readSkillFile(
  skillId: string,
  version: SkillFilesVersion,
  path: string,
  signal?: AbortSignal,
): Promise<SkillFileContentView> {
  return api.get(`${base(skillId)}/versions/${version}/files/${encodeSkillPath(path)}`, {
    schema: SkillFileContentView,
    signal,
  });
}

export function useSkillFile(skillId: string | null, version: SkillFilesVersion | null, path: string | null) {
  return useQuery({
    queryKey: skillQueryKeys.file(skillId ?? "", version ?? "working", path ?? ""),
    queryFn: ({ signal }) => readSkillFile(skillId ?? "", version ?? "working", path ?? "", signal),
    enabled: !!skillId && version !== null && !!path,
    retry: noRetryOn4xx,
  });
}

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

function contentTypeOf(file: Pick<SkillFileContentView, "kind" | "path">): string {
  if (file.kind === "text") return "text/plain";
  const ext = file.path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_TYPES[ext] ?? "application/octet-stream";
}

/**
 * One skill file for the 07.25 `FileViewer` (UI-SPEC § 2.4, R6): the `skill` root's item and its reads. Editable only
 * on the maintainer's working copy (`canEdit`) for a text file within 256 KB; a saved version is read only. No HTML
 * preview route exists for skills (§ 3.3), so the viewer shows HTML as code.
 */
export function skillFileSource({
  skillId,
  title,
  version,
  file,
  canEdit,
}: {
  skillId: string;
  title: string;
  version: SkillFilesVersion;
  file: SkillFileContentView;
  canEdit: boolean;
}): FileSource<SkillFileLocator> {
  const parts = file.path.split("/");
  const name = parts[parts.length - 1] ?? file.path;
  const changeable = canEdit && version === "working";
  const editable = changeable && file.kind === "text" && file.bytes <= STORE_SKILL_LIMITS.textBytes;
  const contentType = contentTypeOf(file);
  const item: FileItem<SkillFileLocator> = {
    locator: { root: "skill", agentId: null, ref: skillFileRef(skillId, version, file.path) },
    name,
    size: file.bytes,
    contentType,
    viewerKind: viewerKindOf(name),
    version: file.sha256,
    location: [`Files of ${title}`, ...parts.slice(0, -1)],
    editable,
    canChange: changeable,
    readOnly: !changeable,
    agent: null,
  };
  return {
    item,
    readText: async () => ({ text: file.text ?? "", version: file.sha256 }),
    async saveInstalled() {
      if (!installedTransfer()) throw new Error("Download unavailable");
      const target = { name, expectedBytes: file.bytes };
      if (file.kind === "text") {
        const path = `${base(skillId)}/versions/${version}/files/${encodeSkillPath(file.path)}`;
        const result = await workspaceFetch(path, {}, undefined, { ...target, textVersion: file.sha256 });
        if (result.status !== 204) throw new Error("Download unavailable");
        return;
      }
      const fresh = await readSkillFile(skillId, version, file.path);
      if (
        !fresh.downloadUrl ||
        fresh.path !== file.path ||
        fresh.sha256 !== file.sha256 ||
        fresh.bytes !== file.bytes
      )
        throw new Error("Download unavailable");
      const result = await workspaceFetch(fresh.downloadUrl, {}, undefined, target);
      if (result.status !== 204) throw new Error("Download unavailable");
    },
    async readBytes() {
      if (file.kind === "text") return new Blob([file.text ?? ""], { type: "text/plain;charset=utf-8" });
      // The presigned link is short-lived: read it again when it is missing.
      const url =
        (installedTransfer() ? undefined : file.downloadUrl) ??
        (await readSkillFile(skillId, version, file.path)).downloadUrl;
      if (!url) throw new ApiRequestError(404, "skill_not_found", "This file isn't available");
      let res: Response;
      try {
        res = await workspaceFetch(url, { credentials: "omit" });
      } catch {
        throw new ApiRequestError(0, "network_error", "Can't reach the server");
      }
      if (!res.ok) throw new ApiRequestError(res.status, `http_${res.status}`, "Couldn't read the file");
      const blob = await res.blob();
      return blob.type ? blob : new Blob([blob], { type: contentType });
    },
  };
}

export function useSkillDiff(skillId: string | null, from: number | null, to: number | null) {
  return useQuery({
    queryKey: skillQueryKeys.diff(skillId ?? "", from ?? 0, to ?? 0),
    queryFn: ({ signal }) =>
      api.get(`${base(skillId ?? "")}/diff?from=${from}&to=${to}`, { schema: SkillDiffView, signal }),
    enabled: !!skillId && from !== null && to !== null && from !== to,
    retry: noRetryOn4xx,
  });
}

export function useSkillUsage(skillId: string | null, enabled = true) {
  return useQuery({
    queryKey: skillQueryKeys.usage(skillId ?? ""),
    queryFn: ({ signal }) => api.get(`${base(skillId ?? "")}/usage`, { schema: SkillUsageView, signal }),
    enabled: enabled && !!skillId,
    retry: noRetryOn4xx,
  });
}

/** `GET /skills/:id/access` (maintainers): scope, grants, rules and the targets the viewer may use. */
export function useSkillAccess(skillId: string | null, enabled = true) {
  return useQuery({
    queryKey: skillQueryKeys.access(skillId ?? ""),
    queryFn: ({ signal }) => api.get(`${base(skillId ?? "")}/access`, { schema: SkillAccessView, signal }),
    enabled: enabled && !!skillId,
    retry: noRetryOn4xx,
  });
}

/** A Require target as the impact route names it: `org` or `unit:<id>`. */
export type RuleImpactTarget = "org" | `unit:${string}`;

export function ruleTargetKey(target: SkillRuleTarget): RuleImpactTarget {
  return target.kind === "org" ? "org" : `unit:${target.unitId}`;
}

/** The Require dialog's live count for the chosen target (`GET /skills/:id/rules/impact?target=`); sends nothing. */
export function useSkillRuleImpact(skillId: string | null, target: RuleImpactTarget | null) {
  return useQuery({
    queryKey: skillQueryKeys.ruleImpact(skillId ?? "", target ?? ""),
    queryFn: ({ signal }) =>
      api.get(`${base(skillId ?? "")}/rules/impact?target=${enc(target ?? "")}`, {
        schema: SkillRuleImpactView,
        signal,
      }),
    enabled: !!skillId && target !== null,
    retry: noRetryOn4xx,
  });
}

/** `GET /skill-reviews/:id`: the review the skill page's `?review=` opens (plan 35's `useSkillReview` reads the same). */
export function useSkillPageReview(reviewId: string | null) {
  return useQuery({
    queryKey: skillQueryKeys.review(reviewId ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/skill-reviews/${enc(reviewId ?? "")}`, { schema: SkillReviewView, signal }),
    enabled: !!reviewId,
    retry: noRetryOn4xx,
  });
}

/** `GET /skill-drafts/:draftId`: the person's own draft the New skill form starts from (`?draft=`). */
export function useSkillDraftPrefill(draftId: string | null) {
  return useQuery({
    queryKey: skillQueryKeys.draft(draftId ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/skill-drafts/${enc(draftId ?? "")}`, { schema: SkillDraftCardView, signal }),
    enabled: !!draftId,
    retry: noRetryOn4xx,
  });
}

// ---------------------------------------------------------------- imports (R13)

/** While an import uploads or is read, its page polls every 3 s as a fallback to `skill_import.updated`. */
export function skillImportRefetchInterval(status: SkillImportStatus | undefined): number | false {
  return status === "uploading" || status === "parsing" ? 3000 : false;
}

export function skillImportQueryOptions(importId: string) {
  return {
    queryKey: skillQueryKeys.import(importId),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.get(`/api/v1/skill-imports/${enc(importId)}`, { schema: SkillImportView, signal }),
    retry: noRetryOn4xx,
    refetchInterval: (query: { state: { data?: SkillImportView } }) =>
      skillImportRefetchInterval(query.state.data?.status),
  };
}

/** `POST /skill-imports`: the import's id, and for a ZIP the presigned PUT. */
export const SkillImportStarted: Schema<{ importId: string; upload?: { url: string; expiresAt: string } }> = {
  parse(data: unknown) {
    const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const importId = Id.parse(raw.importId);
    const up = raw.upload as { url?: unknown; expiresAt?: unknown } | undefined;
    if (up === undefined) return { importId };
    if (typeof up?.url !== "string" || !URL.canParse(up.url) || typeof up.expiresAt !== "string")
      throw new Error("upload: not a presigned URL");
    return { importId, upload: { url: up.url, expiresAt: up.expiresAt } };
  },
};

export interface SkillImportsToday {
  count: number;
  limit: number;
  allowedHosts: string[];
  /** The upload cap; null when the server has no object storage (ZIP uploads off). */
  maxBytes: number | null;
}

const SkillImportsTodaySchema: Schema<SkillImportsToday> = {
  parse(data: unknown) {
    const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const int = (v: unknown, key: string) => {
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new Error(`${key}: not a count`);
      return v;
    };
    const hosts = raw.allowedHosts;
    if (!Array.isArray(hosts) || !hosts.every((h) => typeof h === "string")) throw new Error("allowedHosts");
    return {
      count: int(raw.count, "count"),
      limit: int(raw.limit, "limit"),
      allowedHosts: hosts as string[],
      maxBytes: raw.maxBytes === null ? null : int(raw.maxBytes, "maxBytes"),
    };
  },
};

/** `GET /me/skill-imports/today`: today's count, the daily limit, the allowed Git sites and the upload cap. */
export function useSkillImportsToday() {
  return useQuery({
    queryKey: skillQueryKeys.importsToday,
    queryFn: ({ signal }) =>
      api.get("/api/v1/me/skill-imports/today", { schema: SkillImportsTodaySchema, signal }),
    retry: noRetryOn4xx,
  });
}

export function useSkillImportView(importId: string | null) {
  return useQuery({ ...skillImportQueryOptions(importId ?? ""), enabled: !!importId });
}

export interface ZipImportInput {
  file: File;
  updateSkillId?: string | null;
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
}

/**
 * A ZIP import (D-29): create the import (`POST /skill-imports`), PUT the bytes to the presigned URL (never through the
 * API), then mark it uploaded so the server reads it. `upload` is the PUT (tests pass their own).
 */
export async function runZipImport(
  { file, updateSkillId, signal, onProgress }: ZipImportInput,
  upload: typeof uploadImportFile = uploadImportFile,
): Promise<SkillImportView> {
  const started = await api.post("/api/v1/skill-imports", {
    body: {
      source: "zip",
      filename: file.name,
      bytes: file.size,
      ...(updateSkillId ? { updateSkillId } : {}),
    },
    schema: SkillImportStarted,
  });
  if (!started.upload) throw new ApiRequestError(500, "failed", "The upload could not start");
  await upload(started.upload.url, file, signal, onProgress);
  return api.post(`/api/v1/skill-imports/${enc(started.importId)}/uploaded`, { schema: SkillImportView });
}

/** Applies the chosen skills of a ready import, bound to the preview the person saw (UI-SPEC § 8.5). */
export function applySkillImport({
  importId,
  names,
  previewHash,
}: {
  importId: string;
  names: string[];
  previewHash: string;
}): Promise<ApplySkillImportResponse> {
  return api.post(`/api/v1/skill-imports/${enc(importId)}/apply`, {
    body: { names, previewHash },
    schema: ApplySkillImportResponse,
  });
}

/** After an apply: every list, and each skill it created or gave a new version (the import view refetches apart). */
export function onSkillImportApplied(qc: QueryClient, res: ApplySkillImportResponse): void {
  void qc.invalidateQueries({ queryKey: skillQueryKeys.lists });
  const ids =
    res.outcome === "created"
      ? res.skills.map((s) => s.skillId)
      : res.outcome === "version"
        ? [res.skillId]
        : [];
  for (const id of ids) void qc.invalidateQueries({ queryKey: skillQueryKeys.skill(id) });
}

/** Start, apply and discard an import (R13); each is one call and refreshes the import and today's count. */
export function useSkillImport() {
  const qc = useQueryClient();
  const touch = (importId?: string) => {
    if (importId) void qc.invalidateQueries({ queryKey: skillQueryKeys.import(importId) });
    void qc.invalidateQueries({ queryKey: skillQueryKeys.importsToday });
  };
  const startZip = useMutation({
    mutationFn: (input: ZipImportInput) => runZipImport(input),
    onSuccess: (view) => {
      qc.setQueryData(skillQueryKeys.import(view.id), view);
      touch();
    },
  });
  const startGit = useMutation({
    mutationFn: ({ url, ref, updateSkillId }: { url: string; ref?: string; updateSkillId?: string | null }) =>
      api.post("/api/v1/skill-imports", {
        body: {
          source: "git",
          url,
          ...(ref ? { ref } : {}),
          ...(updateSkillId ? { updateSkillId } : {}),
        },
        schema: SkillImportStarted,
      }),
    onSuccess: (started) => touch(started.importId),
  });
  const apply = useMutation({
    mutationFn: applySkillImport,
    onSuccess: (res) => onSkillImportApplied(qc, res),
    onSettled: (_v, _e, { importId }) => touch(importId),
  });
  const discard = useMutation({
    mutationFn: ({ importId }: { importId: string }) =>
      api.post(`/api/v1/skill-imports/${enc(importId)}/discard`),
    onSettled: (_v, _e, { importId }) => touch(importId),
  });
  return { startZip, startGit, apply, discard };
}

// ---------------------------------------------------------------- an agent's draft into the working copy (D-13)

/** Drafts already loaded on this page (a draft loads once, even when the effect runs twice). */
const loadedDrafts = new Set<string>();

/** True the first time a skill's draft is claimed for loading, false after. */
export function claimDraftLoad(skillId: string, draftId: string): boolean {
  const key = `${skillId}:${draftId}`;
  if (loadedDrafts.has(key)) return false;
  loadedDrafts.add(key);
  return true;
}

/** `?draft=` on a maintainer's skill page loads the agent's draft into their working copy, once. */
export function useLoadDraft(
  skillId: string | null,
  draftId: string | null,
  enabled: boolean,
  load: () => void,
) {
  useEffect(
    function loadDraftEffect() {
      if (enabled && skillId && draftId && claimDraftLoad(skillId, draftId)) load();
    },
    [enabled, skillId, draftId, load],
  );
}

// ---------------------------------------------------------------- Save version's +N −M

type LineCounts = { added: number; removed: number };

/**
 * Save version's counts, read only while the dialog is open: each modified text file of the working copy (keyed by its
 * sha, so a later edit reads again) against the version the copy started from. A file read in pages has no count.
 */
export function useWorkingLineCounts(
  skillId: string | null,
  baseSeq: number | null,
  files: readonly { path: string; sha256: string | null }[],
  enabled: boolean,
): ReadonlyMap<string, LineCounts> {
  const id = skillId ?? "";
  return useQueries({
    queries: files.map((f) => ({
      queryKey: [...skillQueryKeys.skill(id), "line-counts", baseSeq, f.path, f.sha256] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<LineCounts | null> => {
        const [before, after] = await Promise.all([
          readSkillFile(id, baseSeq ?? 0, f.path, signal),
          readSkillFile(id, "working", f.path, signal),
        ]);
        if (before.nextOffset !== undefined || after.nextOffset !== undefined) return null;
        // Loaded on demand: CodeMirror's line diff stays out of the reader path (07.27-41).
        const { textLineCounts } = await import("./skill-line-counts");
        return textLineCounts(before.text ?? "", after.text ?? "");
      },
      enabled: enabled && !!skillId && baseSeq !== null,
      staleTime: Number.POSITIVE_INFINITY,
      retry: noRetryOn4xx,
    })),
    combine: (results) => {
      const out = new Map<string, LineCounts>();
      results.forEach((r, i) => {
        const path = files[i]?.path;
        if (path && r.data) out.set(path, r.data);
      });
      return out;
    },
  });
}

// ---------------------------------------------------------------- downloads

/** The file name of a `content-disposition: attachment; filename="…"` header, else the fallback. */
export function dispositionName(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/iu.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // fall through to the plain name
    }
  }
  const plain = /filename="?([^";]+)"?/iu.exec(header);
  const name = plain?.[1]?.trim();
  return name && !name.includes("/") && !name.includes("\\") ? name : fallback;
}

/** Saves a blob under `name` through a temporary object URL. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Saves what a route answers as an attachment, under the name the API gives it. */
export async function downloadFrom(path: string, init: RequestInit, fallback: string): Promise<void> {
  const { apiUrl } = getRuntimeConfig();
  let res: Response;
  try {
    res = await workspaceFetch(`${apiUrl}${path}`, { ...init, credentials: "include" }, undefined, fallback);
    if (installedTransfer() && res.status === 204) return;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    throw new ApiRequestError(0, "network_error", "Can't reach the server");
  }
  if (!res.ok) {
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: { code?: unknown } } | null;
      if (typeof body?.error?.code === "string") code = body.error.code;
    } catch {
      // no JSON body
    }
    const bare = bareResponseError(res.status);
    throw code ? new ApiRequestError(res.status, code, bare.message) : bare;
  }
  saveBlob(await res.blob(), dispositionName(res.headers.get("content-disposition"), fallback));
}

/** Export ZIP of one skill (a saved version with `seq`, else its stable version), saved under the server's name. */
export function downloadSkillZip(skillId: string, seq?: number): Promise<void> {
  return downloadFrom(`${base(skillId)}/export${seq ? `?seq=${seq}` : ""}`, { method: "GET" }, "skill.zip");
}

/** Export skills…: up to 50 skills in one ZIP (`POST /skills/export`). */
export function downloadSkillsZip(skillIds: readonly string[]): Promise<void> {
  return downloadFrom(
    "/api/v1/skills/export",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: skillIds }),
    },
    "skills.zip",
  );
}

// ---------------------------------------------------------------- install, uninstall, roll back (one tap, Undo)

/** Refreshes every list and the one skill (its page, versions, files and the rest under `skill(id)`). */
export function invalidateSkill(qc: QueryClient, skillId: string): void {
  void qc.invalidateQueries({ queryKey: skillQueryKeys.lists });
  void qc.invalidateQueries({ queryKey: skillQueryKeys.skill(skillId) });
}

export interface InstallInput {
  skillId: string;
  title: string;
  channel?: SkillChannel;
  /** The act is an Undo: no toast of its own. */
  undo?: boolean;
}

const INSTALL_FAILED = "Couldn't install the skill. Try again.";
const UNINSTALL_FAILED = "Couldn't uninstall the skill. Try again.";
const VERSION_FAILED = "Couldn't change the version. Try again.";
const ROLLBACK_FAILED = "Couldn't roll back the skill. Try again.";

/**
 * Install (U-5): one tap, no dialog. `POST /skills/:id/install`; the toast names who can use it with an Undo that
 * uninstalls. The options live outside the hook so an Undo still runs after its row (or page) has left the screen.
 */
export function installMutationOptions(
  qc: QueryClient,
): MutationOptions<SkillRowViewer, unknown, InstallInput> {
  return {
    mutationFn: ({ skillId, channel }) =>
      api.post(`${base(skillId)}/install`, { body: channel ? { channel } : {}, schema: SkillRowViewer }),
    onSuccess: (_viewer, { skillId, title, channel, undo }) => {
      if (undo) return;
      toast(`Installed «${title}». Your agents, Work Zone sessions and AI chats can use it.`, {
        action: {
          label: "Undo",
          onClick: () => {
            new MutationObserver(qc, uninstallMutationOptions(qc))
              .mutate({ skillId, title, channel, undo: true })
              .catch(() => undefined);
          },
        },
      });
    },
    onError: (err) => {
      toast.error(skillErrorText(err, INSTALL_FAILED));
    },
    onSettled: (_r, _e, { skillId }) => invalidateSkill(qc, skillId),
  };
}

/** Uninstall (U-5): one tap; the toast's Undo installs it again with the same channel. */
export function uninstallMutationOptions(
  qc: QueryClient,
): MutationOptions<SkillRowViewer, unknown, InstallInput> {
  return {
    mutationFn: ({ skillId }) => api.del(`${base(skillId)}/install`, { schema: SkillRowViewer }),
    onSuccess: (_viewer, { skillId, title, channel, undo }) => {
      if (undo) return;
      toast(`Uninstalled «${title}».`, {
        action: {
          label: "Undo",
          onClick: () => {
            new MutationObserver(qc, installMutationOptions(qc))
              .mutate({ skillId, title, channel, undo: true })
              .catch(() => undefined);
          },
        },
      });
    },
    onError: (err) => {
      toast.error(skillErrorText(err, UNINSTALL_FAILED));
    },
    onSettled: (_r, _e, { skillId }) => invalidateSkill(qc, skillId),
  };
}

export interface RollbackInput {
  skillId: string;
  /** The version made stable again, and its name for the toast. */
  seq: number;
  version: string;
  undo?: boolean;
}

/**
 * Roll back (U-11): one tap with Undo. The stable version before the act is read from the versions cache, so the
 * Undo rolls back to exactly that seq.
 */
export function rollbackMutationOptions(
  qc: QueryClient,
): MutationOptions<unknown, unknown, RollbackInput, { previous: { seq: number; version: string } | null }> {
  return {
    mutationFn: ({ skillId, seq }) => api.post(`${base(skillId)}/rollback`, { body: { seq } }),
    onMutate: ({ skillId }) => {
      const versions = qc.getQueryData<SkillVersionView[]>(skillQueryKeys.versions(skillId)) ?? [];
      const stable = versions.find((v) => v.labels.includes("stable"));
      return { previous: stable ? { seq: stable.seq, version: stable.version } : null };
    },
    onSuccess: (_r, { skillId, version, undo }, context) => {
      if (undo) return;
      const previous = context?.previous ?? null;
      toast(
        `Rolled back to ${version}. It's the stable version again for everyone who follows stable.`,
        previous
          ? {
              action: {
                label: "Undo",
                onClick: () => {
                  new MutationObserver(qc, rollbackMutationOptions(qc))
                    .mutate({ skillId, seq: previous.seq, version: previous.version, undo: true })
                    .catch(() => undefined);
                },
              },
            }
          : undefined,
      );
    },
    onError: (err) => {
      toast.error(skillErrorText(err, ROLLBACK_FAILED));
    },
    onSettled: (_r, _e, { skillId }) => invalidateSkill(qc, skillId),
  };
}

// ---------------------------------------------------------------- built-in packs (07.45-15; D-18, D-19, D-21)

const packBase = (packId: string) => `/api/v1/skills/packs/${enc(packId)}`;

/** `GET /skills/packs?q=`: the packs and, with `q`, the matching catalog skills. */
export function packListQueryOptions(q: string) {
  const query = q.trim().slice(0, 100);
  return {
    queryKey: skillQueryKeys.packList(query),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.get(query ? `/api/v1/skills/packs?${new URLSearchParams({ q: query })}` : "/api/v1/skills/packs", {
        schema: SkillPackListResponse,
        signal,
      }),
    retry: noRetryOn4xx,
  };
}

/** Explore's Packs group: the search reaches the server with the same 200 ms debounce as the Explore list. */
export function usePacks(q: string, enabled = true) {
  const debounced = useDebounced(q.trim().slice(0, 100), SKILLS_SEARCH_DEBOUNCE_MS);
  return useQuery({ ...packListQueryOptions(debounced), enabled });
}

/** `GET /skills/packs/:packId`: the pack, its skills as standard rows and where the viewer may require it. */
export function packQueryOptions(packId: string) {
  return {
    queryKey: skillQueryKeys.pack(packId),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.get(packBase(packId), { schema: SkillPackDetailResponse, signal }),
    retry: noRetryOn4xx,
  };
}

export function usePack(packId: string | null) {
  return useQuery({ ...packQueryOptions(packId ?? ""), enabled: !!packId });
}

const PACK_INSTALL_FAILED = "Couldn't install the pack. Try again.";
const PACK_UNINSTALL_FAILED = "Couldn't uninstall the pack. Try again.";

/**
 * A pack act's refusal: `skill_install_cap` with the server's `{ freeSlots, needed }` names both numbers (D-21);
 * every other code reads as `skillErrorText` reads it.
 */
export function packErrorText(err: unknown, couldnt: string): string {
  if (isApiError(err) && err.code === "skill_install_cap") {
    const d = detailsOf(err);
    const free = typeof d?.freeSlots === "number" ? d.freeSlots : null;
    const needed = typeof d?.needed === "number" ? d.needed : null;
    if (free !== null && needed !== null) {
      return `You can install ${free} more ${free === 1 ? "skill" : "skills"}; this pack needs ${needed}.`;
    }
  }
  return skillErrorText(err, couldnt);
}

/** Refreshes every list (the pack grid and pages with them) and each skill the act touched. */
function invalidatePackSkills(qc: QueryClient, skillIds: readonly string[]): void {
  void qc.invalidateQueries({ queryKey: skillQueryKeys.lists });
  for (const id of skillIds) void qc.invalidateQueries({ queryKey: skillQueryKeys.skill(id) });
}

export interface PackInput {
  packId: string;
  title: string;
  undo?: boolean;
}

export interface UninstallPackInput extends PackInput {
  /** Undo: exactly the ids the install answered. Without them, every own install of the pack. */
  skillIds?: readonly string[];
  /** The pack's skill titles by id, to name the ones a rule keeps Required. */
  titles?: Readonly<Record<string, string>>;
}

/**
 * Install pack (D-21): one tap. The toast's Undo sends the pack DELETE with exactly the `installedSkillIds` of this
 * answer, so a skill the person had before stays. Options outside the hook, so the Undo runs after the card leaves.
 */
export function installPackMutationOptions(
  qc: QueryClient,
): MutationOptions<InstallSkillPackResponse, unknown, PackInput> {
  return {
    mutationFn: ({ packId }) =>
      api.post(`${packBase(packId)}/install`, { body: {}, schema: InstallSkillPackResponse }),
    onSuccess: (res, { packId, title, undo }) => {
      if (undo) return;
      const ids = res.installedSkillIds;
      if (ids.length === 0) {
        toast(`Everything in «${title}» is already installed.`);
        return;
      }
      const n = ids.length === 1 ? "1 skill" : `${ids.length} skills`;
      toast(`Installed «${title}»: ${n}. Your agents, Work Zone sessions and AI chats can use them.`, {
        action: {
          label: "Undo",
          onClick: () => {
            new MutationObserver(qc, uninstallPackMutationOptions(qc))
              .mutate({ packId, title, skillIds: ids, undo: true })
              .catch(() => undefined);
          },
        },
      });
    },
    onError: (err) => {
      toast.error(packErrorText(err, PACK_INSTALL_FAILED));
    },
    onSettled: (res) => invalidatePackSkills(qc, res?.installedSkillIds ?? []),
  };
}

/** «A», «B» and «C». */
function titleList(titles: readonly string[]): string {
  const q = titles.map((t) => `«${t}»`);
  return q.length <= 1 ? (q[0] ?? "") : `${q.slice(0, -1).join(", ")} and ${q.at(-1)}`;
}

/** " «A» stays: <why it>." / " 2 skills stay: <why them>." (titles when every id has one, else a count). */
function keptTail(
  ids: readonly string[],
  titles: Readonly<Record<string, string>>,
  it: string,
  them: string,
): string {
  if (ids.length === 0) return "";
  const named = ids.map((id) => titles[id]).filter((t): t is string => !!t);
  if (named.length === ids.length) {
    return ` ${titleList(named)} ${named.length === 1 ? `stays: ${it}` : `stay: ${them}`}.`;
  }
  return ` ${ids.length === 1 ? `1 skill stays: ${it}` : `${ids.length} skills stay: ${them}`}.`;
}

/**
 * Uninstall pack (or the install's Undo): the toast says which pack skills a rule keeps Required for the viewer and
 * (07.45 WR-02) which stay because another pack she has fully installed holds them.
 */
export function uninstallPackMutationOptions(
  qc: QueryClient,
): MutationOptions<UninstallSkillPackResponse, unknown, UninstallPackInput> {
  return {
    mutationFn: ({ packId, skillIds }) =>
      api.del(`${packBase(packId)}/install`, {
        ...(skillIds ? { body: { skillIds: [...skillIds] } } : {}),
        schema: UninstallSkillPackResponse,
      }),
    onSuccess: (res, { title, titles = {}, undo }) => {
      if (undo) return;
      const required = keptTail(
        res.keptRequiredSkillIds,
        titles,
        "it's required for you",
        "they're required for you",
      );
      const shared = keptTail(
        res.keptInOtherPackSkillIds,
        titles,
        "another pack you have uses it",
        "another pack you have uses them",
      );
      toast(`Uninstalled «${title}».${required}${shared}`);
    },
    onError: (err) => {
      toast.error(packErrorText(err, PACK_UNINSTALL_FAILED));
    },
    onSettled: (res) => invalidatePackSkills(qc, res?.uninstalledSkillIds ?? []),
  };
}

export interface RequirePackInput extends PackInput {
  target: SkillRuleTarget;
  /** Who it is required for, in the toast ("the whole company", "Sales"). */
  unit: string;
}

/** Require for… (D-19): one rule per pack skill on the target; the dialog shows the refusal (no error toast). */
export function requirePackMutationOptions(
  qc: QueryClient,
): MutationOptions<RequireSkillPackResponse, unknown, RequirePackInput> {
  return {
    mutationFn: ({ packId, target }) =>
      api.post(`${packBase(packId)}/require`, { body: { target }, schema: RequireSkillPackResponse }),
    onSuccess: (_r, { title, unit }) => toast(`«${title}» is required for ${unit}.`),
    onSettled: () => void qc.invalidateQueries({ queryKey: skillQueryKeys.lists }),
  };
}

/** The pack acts, each one `useMutation` (the server decides every one again). */
export function usePackMutations() {
  const qc = useQueryClient();
  return {
    install: useMutation(installPackMutationOptions(qc)),
    uninstall: useMutation(uninstallPackMutationOptions(qc)),
    require: useMutation(requirePackMutationOptions(qc)),
  };
}

// ---------------------------------------------------------------- every other act

/** What a list row or the page acts on. */
export interface SkillRef {
  skillId: string;
  title: string;
}

/** An object answer with the named string fields (`Id`-checked where `ids` says so); other keys are ignored. */
function fields<K extends string>(keys: readonly K[], ids: readonly K[] = []): Schema<Record<K, string>> {
  return {
    parse(data: unknown): Record<K, string> {
      const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const out = {} as Record<K, string>;
      for (const key of keys) {
        const value = raw[key];
        if (typeof value !== "string") throw new Error(`${key}: not a string`);
        if (ids.includes(key)) Id.parse(value);
        out[key] = value;
      }
      return out;
    },
  };
}

const OfferDecision = fields(["skillId", "state"], ["skillId"]);
const CreatedSkill = fields(["skillId"], ["skillId"]);
const SavedVersion: Schema<{ seq: number; version: string }> = {
  parse(data: unknown) {
    const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const { seq, version } = raw;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) throw new Error("seq: not a seq");
    if (typeof version !== "string") throw new Error("version: not a string");
    return { seq, version };
  },
};

/** The version id of a seq, read through the versions query (pins name a version id). */
async function versionIdOf(qc: QueryClient, skillId: string, seq: number): Promise<string> {
  const versions = await qc.fetchQuery({ ...skillVersionsQueryOptions(skillId), staleTime: 10_000 });
  const v = versions.find((x) => x.seq === seq);
  if (!v) throw new ApiRequestError(404, "skill_not_found", "This version isn't available");
  return v.id;
}

/**
 * Every act on skills, each one `useMutation` (one call, the server decides). List acts (install, uninstall, the
 * channel and the pin, the offer) carry their skill in the variables; the page's acts use `skillId`. Toasts carry the
 * UI-SPEC words; dialog acts show their refusal inside the dialog (`skillErrorText(mutation.error, …)`), so they never
 * toast an error.
 */
export function useSkillMutations(skillId: string | null) {
  const qc = useQueryClient();
  const id = () => {
    if (!skillId) throw new Error("useSkillMutations: no skill");
    return skillId;
  };
  const touch = (sid = skillId) => {
    if (sid) invalidateSkill(qc, sid);
  };

  const install = useMutation(installMutationOptions(qc));
  const uninstall = useMutation(uninstallMutationOptions(qc));
  const rollback = useMutation(rollbackMutationOptions(qc));

  const patchInstall = (sid: string, body: PatchInstallRequest) =>
    api.patch(`${base(sid)}/install`, { body, schema: SkillRowViewer });

  const setChannel = useMutation({
    mutationFn: ({ skillId: sid, channel }: SkillRef & { channel: SkillChannel }) =>
      patchInstall(sid, { channel, pinnedVersionId: null }),
    onSuccess: (_v, { channel }) => toast(channelToast(channel)),
    onError: (err) => toast.error(skillErrorText(err, VERSION_FAILED)),
    onSettled: (_r, _e, { skillId: sid }) => touch(sid),
  });
  const pin = useMutation({
    mutationFn: async ({
      skillId: sid,
      channel,
      seq,
    }: SkillRef & { channel: SkillChannel; seq: number; version: string }) =>
      patchInstall(sid, { channel, pinnedVersionId: await versionIdOf(qc, sid, seq) }),
    onSuccess: (_v, { version }) => toast(channelToast("pinned", version)),
    onError: (err) => toast.error(skillErrorText(err, VERSION_FAILED)),
    onSettled: (_r, _e, { skillId: sid }) => touch(sid),
  });
  const unpin = useMutation({
    mutationFn: ({ skillId: sid, channel }: SkillRef & { channel: SkillChannel }) =>
      patchInstall(sid, { channel, pinnedVersionId: null }),
    onSuccess: (_v, { channel }) => toast(channelToast(channel)),
    onError: (err) => toast.error(skillErrorText(err, VERSION_FAILED)),
    onSettled: (_r, _e, { skillId: sid }) => touch(sid),
  });

  const offerInstall = useMutation({
    mutationFn: ({ skillId: sid }: SkillRef) =>
      api.post(`/api/v1/skill-offers/${enc(sid)}/install`, { schema: OfferDecision }),
    onSuccess: (_v, { title }) => toast(`Installed «${title}». Your agents can use it now.`),
    onError: (err) => toast.error(skillErrorText(err, INSTALL_FAILED)),
    onSettled: (_r, _e, { skillId: sid }) => touch(sid),
  });
  const offerReject = useMutation({
    mutationFn: ({ skillId: sid }: SkillRef) =>
      api.post(`/api/v1/skill-offers/${enc(sid)}/reject`, { schema: OfferDecision }),
    onSuccess: () => toast("Rejected. It stays in Shared with me if you change your mind."),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't reject the offer. Try again.")),
    onSettled: (_r, _e, { skillId: sid }) => touch(sid),
  });

  const create = useMutation({
    mutationFn: (body: CreateSkillRequest) => api.post("/api/v1/skills", { body, schema: CreatedSkill }),
    onSuccess: (_v, body) => {
      toast(`Created «${body.title}». Your agents can use it now.`);
      void qc.invalidateQueries({ queryKey: skillQueryKeys.lists });
      if (body.draftId) void qc.invalidateQueries({ queryKey: skillQueryKeys.draft(body.draftId) });
    },
  });

  const share = useMutation({
    mutationFn: (grants: ShareSkillRequest["grants"]) =>
      api.post(`${base(id())}/grants`, { body: { grants }, schema: arrayOf(SkillGrantView) }),
    onSuccess: (_v, grants) => toast(`Shared with ${grants.length} people and teams. They'll get an offer.`),
    onSettled: () => touch(),
  });
  const updateGrant = useMutation({
    mutationFn: ({ grantId, level }: { grantId: string; level: SkillGrantLevel }) =>
      api.patch(`${base(id())}/grants/${enc(grantId)}`, { body: { level }, schema: SkillGrantView }),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't change the access. Try again.")),
    onSettled: () => touch(),
  });
  const unshare = useMutation({
    mutationFn: ({ grantId }: { grantId: string; name: string }) =>
      api.del(`${base(id())}/grants/${enc(grantId)}`),
    onSuccess: (_v, { name }) => toast(`Stopped sharing with ${name}.`),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't stop sharing. Try again.")),
    onSettled: () => touch(),
  });

  const require = useMutation({
    mutationFn: ({
      target,
      version,
    }: {
      target: SkillRuleTarget;
      version: "stable" | number;
      title: string;
      unit: string;
    }) => api.post(`${base(id())}/rules`, { body: { target, version }, schema: SkillRuleView }),
    onSuccess: (_v, { title, unit }) => toast(`«${title}» is required for ${unit}.`),
    onSettled: () => touch(),
  });
  const updateRule = useMutation({
    mutationFn: ({ ruleId, version }: { ruleId: string; version: "stable" | number }) =>
      api.patch(`${base(id())}/rules/${enc(ruleId)}`, { body: { version }, schema: SkillRuleView }),
    onSettled: () => touch(),
  });
  const stopRule = useMutation({
    mutationFn: ({ ruleId }: { ruleId: string; title: string; unit: string }) =>
      api.del(`${base(id())}/rules/${enc(ruleId)}`),
    onSuccess: (_v, { title, unit }) => toast(`«${title}» is no longer required for ${unit}.`),
    onSettled: () => touch(),
  });

  const publish = useMutation({
    mutationFn: (body: PublishSkillRequest) =>
      api.post(`${base(id())}/publish`, { body, schema: SkillReviewStarted }),
    onSuccess: (started) => {
      if (!started.selfReview) toast("Sent for review. You'll get a notice when it's decided.");
    },
    onSettled: () => touch(),
  });
  const promote = useMutation({
    mutationFn: ({ seq }: { seq: number }) =>
      api.post(`${base(id())}/promote`, { body: { seq }, schema: SkillReviewStarted }),
    onSuccess: (started) => {
      if (!started.selfReview) toast("Sent for review. You'll get a notice when it's decided.");
    },
    onSettled: () => touch(),
  });

  const markReviewed = useMutation({
    mutationFn: ({ seq }: { seq: number }) => api.post(`${base(id())}/versions/${seq}/reviewed`),
    onSuccess: () => toast("Marked as reviewed."),
    onSettled: () => touch(),
  });
  const archive = useMutation({
    mutationFn: (_v: { title: string }) => api.post(`${base(id())}/archive`),
    onSuccess: (_r, { title }) => toast(`Archived «${title}».`),
    onSettled: () => touch(),
  });
  const restore = useMutation({
    mutationFn: (_v: { title: string }) => api.post(`${base(id())}/restore`),
    onSuccess: (_r, { title }) => toast(`Restored «${title}».`),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't restore the skill. Try again.")),
    onSettled: () => touch(),
  });
  const remove = useMutation({
    mutationFn: (_v: { title: string }) => api.del(base(id())),
    onSuccess: (_r, { title }) => {
      toast(`Deleted «${title}».`);
      if (skillId) qc.removeQueries({ queryKey: skillQueryKeys.skill(skillId) });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: skillQueryKeys.lists }),
  });

  const decideReview = useMutation({
    mutationFn: ({ reviewId, ...body }: ReviewDecisionRequest & { reviewId: string }) =>
      api.post(`/api/v1/skill-reviews/${enc(reviewId)}/decision`, { body, schema: SkillReviewView }),
    onSuccess: (view) => {
      toast(reviewDecidedText(view));
      qc.setQueryData(skillQueryKeys.review(view.id), view);
    },
    onSettled: (_r, _e, { reviewId }) => {
      void qc.invalidateQueries({ queryKey: skillQueryKeys.review(reviewId) });
      touch();
    },
  });
  const withdrawReview = useMutation({
    mutationFn: ({ reviewId }: { reviewId: string }) =>
      api.post(`/api/v1/skill-reviews/${enc(reviewId)}/withdraw`),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't withdraw the review. Try again.")),
    onSettled: (_r, _e, { reviewId }) => {
      void qc.invalidateQueries({ queryKey: skillQueryKeys.review(reviewId) });
      touch();
    },
  });

  return {
    install,
    uninstall,
    setChannel,
    pin,
    unpin,
    offerInstall,
    offerReject,
    create,
    share,
    updateGrant,
    unshare,
    require,
    updateRule,
    stopRule,
    publish,
    promote,
    rollback,
    markReviewed,
    archive,
    restore,
    remove,
    decideReview,
    withdrawReview,
  };
}

/** The decision toast (UI-SPEC "Review sheet"). */
export function reviewDecidedText(view: SkillReviewView): string {
  const d = view.decision;
  if (d?.outcome === "reject") return `Rejected. ${view.requestedBy.name} was told.`;
  const where = view.target.name ?? (view.target.kind === "org" ? "the company" : "its scope");
  return view.kind === "promote"
    ? `Approved. «${view.title}» ${view.version.version} is stable in ${where}.`
    : `Approved. «${view.title}» ${view.version.version} is published to ${where}.`;
}

/** The sheet's read-only outcome after a 409 on a decision (already decided, expired, withdrawn); null otherwise. */
export function reviewOutcomeOf(
  err: unknown,
  view: SkillReviewView | undefined,
): { kind: "already"; by: string } | { kind: "expired" } | { kind: "withdrawn" } | null {
  if (!isApiError(err, 409)) return null;
  if (err.code === "skill_review_decided")
    return { kind: "already", by: view?.decision?.by.name ?? "someone" };
  if (err.code === "skill_review_expired") return { kind: "expired" };
  if (err.code === "skill_review_withdrawn") return { kind: "withdrawn" };
  return null;
}

/** A 409 `skill_base_moved` of a save: the version saved meanwhile and the paths changed on both sides. */
export function baseMovedOf(err: unknown): { version: string; seq: number; paths: string[] } | null {
  if (!isApiError(err, 409) || err.code !== "skill_base_moved") return null;
  const d = detailsOf(err);
  const current = d?.current as { seq?: unknown; version?: unknown } | undefined;
  const paths = Array.isArray(d?.conflicts)
    ? d.conflicts.filter((p): p is string => typeof p === "string")
    : [];
  return {
    version: typeof current?.version === "string" ? current.version : "",
    seq: typeof current?.seq === "number" ? current.seq : 0,
    paths,
  };
}

export type { SkillPublishTarget };

// ---------------------------------------------------------------- the working copy

/**
 * `POST /skills/:id/working/upload`: where to PUT one binary file (in the installed app a main-held ticket), or null
 * when object storage already holds exactly these bytes.
 */
export const WorkingUploadAnswer: Schema<{ uploadUrl: string | null }> = {
  parse(data: unknown) {
    const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const { uploadUrl } = raw;
    if (uploadUrl === null) return { uploadUrl: null };
    if (typeof uploadUrl !== "string" || !URL.canParse(uploadUrl)) throw new Error("uploadUrl: not a URL");
    return { uploadUrl };
  },
};

export function useWorkingCopy(skillId: string | null, enabled = true) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: skillQueryKeys.working(skillId ?? ""),
    queryFn: ({ signal }) => api.get(`${base(skillId ?? "")}/working`, { schema: WorkingCopyView, signal }),
    enabled: enabled && !!skillId,
    retry: noRetryOn4xx,
  });
  const id = () => {
    if (!skillId) throw new Error("useWorkingCopy: no skill");
    return skillId;
  };
  const touch = () => {
    if (skillId) void qc.invalidateQueries({ queryKey: skillQueryKeys.skill(skillId) });
  };
  const putFile = useMutation({
    mutationFn: ({ path, text, baseSha }: { path: string; text: string; baseSha: string | null }) =>
      api.put(`${base(id())}/working/files/${encodeSkillPath(path)}`, { body: { text, baseSha } }),
    onSettled: touch,
  });
  const deleteFile = useMutation({
    mutationFn: ({ path }: { path: string }) =>
      api.del(`${base(id())}/working/files/${encodeSkillPath(path)}`),
    onSettled: touch,
  });
  const rename = useMutation({
    mutationFn: ({ from, to }: { from: string; to: string }) =>
      api.post(`${base(id())}/working/rename`, { body: { from, to } }),
    onSettled: touch,
  });
  const upload = useMutation({
    mutationFn: async ({ file, path }: { file: File; path: string }) => {
      const sid = id();
      if (isTextFile(file)) {
        return api.put(`${base(sid)}/working/files/${encodeSkillPath(path)}`, {
          body: { text: await file.text(), baseSha: null },
        });
      }
      const sha256 = await sha256Hex(file);
      const answer = await api.post(`${base(sid)}/working/upload`, {
        body: { path, bytes: file.size, contentType: "application/octet-stream", sha256 },
        schema: WorkingUploadAnswer,
      });
      if (answer.uploadUrl)
        await uploadImportFile(answer.uploadUrl, file, new AbortController().signal, () => undefined);
      return null;
    },
    onSuccess: (_r, { file }) => toast(`Added ${file.name} to your working copy.`),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't upload the file. Try again.")),
    onSettled: touch,
  });
  const save = useMutation({
    mutationFn: (body: SaveVersionRequest) =>
      api.post(`${base(id())}/working/save`, {
        body,
        schema: SavedVersion,
      }),
    onSuccess: (saved) => toast(`Saved ${saved.version}.`),
    onSettled: () => {
      touch();
      void qc.invalidateQueries({ queryKey: skillQueryKeys.lists });
    },
  });
  const discard = useMutation({
    mutationFn: () => api.del(`${base(id())}/working`),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't discard the changes. Try again.")),
    onSettled: touch,
  });
  const loadDraft = useMutation({
    mutationFn: ({ draftId }: { draftId: string }) =>
      api.post(`${base(id())}/working/load-draft`, { body: { draftId } }),
    onError: (err) => toast.error(skillErrorText(err, "Couldn't load the draft. Try again.")),
    onSettled: touch,
  });
  return { ...query, putFile, deleteFile, rename, upload, save, discard, loadDraft };
}

/** Text files go in as text (kept in PostgreSQL); everything else through the presigned upload. */
function isTextFile(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  return /\.(md|txt|py|js|ts|sh|json|ya?ml|csv|html?|css|toml|xml)$/iu.test(file.name);
}

/** The file's sha256, lowercase hex (the upload route binds the object to it). */
export async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
