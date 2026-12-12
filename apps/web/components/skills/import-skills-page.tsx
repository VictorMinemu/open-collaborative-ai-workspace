"use client";

import { type SkillImportRefusalCode, STORE_SKILL_LIMITS } from "@ocw/contracts";
import { ChevronLeft, CircleX, Import } from "lucide-react";
import Link from "next/link";
import { type FormEvent, type ReactNode, useId } from "react";
import { ImportDropzone } from "@/components/agent/import/import-dropzone";
import { formatBytes, middleEllipsis } from "@/components/chat/attachments/files";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { OFFLINE_SENTENCE, refusalText } from "@/lib/skills-model";

/**
 * `/skills/import` (07.27 D-29, D-60, CD-7, U-9, U-31; UI-SPEC § 8.1–§ 8.3): bring skills from a ZIP (the 07.26
 * dropzone, ZIP only) or a public Git repository, then read, preview and import them as the person's own skills, each
 * marked as outside content. Presentational: the container (plan 33) owns the upload, the job, the polling and the URL
 * (`?id=`, `?update=`); this page renders the step it is given. The client checks on a Git address are a convenience
 * only: the server decides again (allowed sites, https, public).
 */

export const IMPORT_SKILLS_COPY = {
  title: "Import skills",
  back: "Back to Skills",
  backShort: "Skills",
  lead: "Bring skills from a ZIP or a public Git repository. They become your personal skills, marked as outside content until you review them.",
  sourceLabel: "Import from",
  zip: "ZIP file",
  git: "Git URL",
  dropHint: (limit: string) => `ZIP · up to ${limit} · up to ${STORE_SKILL_LIMITS.importSkills} skills`,
  repository: "Repository",
  repositoryPlaceholder: "https://github.com/acme/skills",
  ref: "Branch or tag (optional)",
  refPlaceholder: "main",
  allowedSites: (hosts: readonly string[]) =>
    `Allowed sites: ${hosts.join(", ")}. Your admin sets this list.`,
  read: "Read repository",
  httpsOnly: "Enter an https address.",
  hostNotAllowed: (host: string, hosts: readonly string[]) =>
    `${host} isn't an allowed Git site. Allowed: ${hosts.join(", ")}.`,
  layouts: "We look for SKILL.md at the root, in <name>/ or in skills/<name>/.",
  today: (n: number, limit: number) => `Today: ${n} of ${limit} imports`,
  uploading: (name: string) => `Uploading ${name}`,
  uploadProgress: "Upload progress",
  cancel: "Cancel",
  reading: (label: string) => `Reading ${label}…`,
  readingLeave: "This can take a minute. You can leave this page; it keeps going.",
  chooseAnother: "Choose another file",
  tryAnother: "Try another address",
} as const;

/** A refusal's codes: the server's import codes, and `offline` (the request never left). */
export type ImportSkillsRefusalCode = SkillImportRefusalCode | "offline";

/**
 * A refusal's sentence (§ 8.3, binding), from plan 09's words: `too_large` names the file's size, `host_not_allowed`
 * the host and the allowed sites. A value that is missing never leaves a placeholder (plan 09's fallbacks).
 */
export function importRefusalSentence(
  code: ImportSkillsRefusalCode,
  ctx: { size?: number | null; host?: string | null; hosts: readonly string[] },
): string {
  if (code === "offline") return OFFLINE_SENTENCE;
  return refusalText(code, {
    size: typeof ctx.size === "number" && ctx.size > 0 ? formatBytes(ctx.size) : null,
    host: ctx.host ?? null,
    hosts: ctx.hosts.length > 0 ? ctx.hosts.join(", ") : null,
  });
}

/**
 * The client's check of a Git address (§ 8.1): "Enter an https address." or "{host} isn't an allowed Git site.
 * Allowed: {hosts}.", null when it may be read (or while the scheme is still being typed). The server decides again.
 */
export function gitUrlError(url: string, hosts: readonly string[]): string | null {
  const value = url.trim();
  if (value === "" || "https://".startsWith(value.toLowerCase())) return null;
  if (!URL.canParse(value)) return IMPORT_SKILLS_COPY.httpsOnly;
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username !== "" || parsed.password !== "") {
    return IMPORT_SKILLS_COPY.httpsOnly;
  }
  const host = parsed.hostname.toLowerCase();
  if (!hosts.some((h) => h.toLowerCase() === host)) return IMPORT_SKILLS_COPY.hostNotAllowed(host, hosts);
  return null;
}

export type ImportSkillsPhase = "choose" | "uploading" | "reading" | "refused" | "preview" | "result";

const TOUCH = "max-lg:h-11";

export function ImportSkillsPage({
  source,
  onSourceChange,
  allowedHosts,
  today,
  maxBytes,
  phase,
  fileName,
  progress,
  readingLabel,
  refusal,
  url,
  onUrlChange,
  gitRef,
  onRefChange,
  onFile,
  onRead,
  onCancel,
  onRetry,
  busy = false,
  children,
}: {
  source: "zip" | "git";
  onSourceChange: (source: "zip" | "git") => void;
  /** The Git sites the server allows (the Work Zone policy's list). */
  allowedHosts: readonly string[];
  /** Today's imports and the daily limit; null while unknown. */
  today: { count: number; limit: number } | null;
  /** The server's upload limit; null: no object storage (uploads off); undefined: not known yet. */
  maxBytes: number | null | undefined;
  phase: ImportSkillsPhase;
  fileName?: string;
  /** The upload's progress, 0 to 1. */
  progress?: number;
  /** What is being read: "{host}/{path}" for a repository; the file's name otherwise. */
  readingLabel?: string;
  refusal?: { code: ImportSkillsRefusalCode; size?: number; host?: string };
  url: string;
  onUrlChange: (url: string) => void;
  /** The branch or tag (`ref` in the request; a prop named `ref` would be React's). */
  gitRef: string;
  onRefChange: (ref: string) => void;
  onFile: (file: File) => void;
  onRead: () => void;
  /** Cancel the upload in progress. */
  onCancel: () => void;
  /** After a refusal: back to choosing a file or an address. */
  onRetry: () => void;
  /** A create request is in flight (Choose file and Read repository wait). */
  busy?: boolean;
  /** The preview or the result (plan 21's `ImportSkillsPreview` / `ImportSkillsResult`). */
  children?: ReactNode;
}) {
  let body: ReactNode;
  switch (phase) {
    case "uploading":
      body = <UploadProgress name={fileName ?? ""} fraction={progress ?? 0} onCancel={onCancel} />;
      break;
    case "reading":
      body = <ReadingBlock label={readingLabel ?? fileName ?? ""} />;
      break;
    case "refused":
      body = (
        <ImportSkillsRefused
          refusal={refusal ?? { code: "failed" }}
          hosts={allowedHosts}
          source={source}
          onRetry={onRetry}
        />
      );
      break;
    case "preview":
    case "result":
      body = children;
      break;
    case "choose":
      body = (
        <SourceChooser
          source={source}
          onSourceChange={onSourceChange}
          allowedHosts={allowedHosts}
          today={today}
          maxBytes={maxBytes}
          url={url}
          onUrlChange={onUrlChange}
          gitRef={gitRef}
          onRefChange={onRefChange}
          onFile={onFile}
          onRead={onRead}
          busy={busy}
        />
      );
      break;
  }

  return (
    <div data-testid="import-skills-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center border-b pl-1.5 sm:pl-4">
        <Link
          href="/skills"
          aria-label={IMPORT_SKILLS_COPY.back}
          className="flex size-11 shrink-0 items-center justify-center gap-0.5 rounded-md text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 sm:h-8 sm:w-auto sm:px-1.5"
        >
          <ChevronLeft aria-hidden className="size-5 sm:size-4" />
          <span className="max-sm:sr-only">{IMPORT_SKILLS_COPY.backShort}</span>
        </Link>
        <span aria-hidden className="mx-1 hidden h-5 w-px bg-border sm:block" />
        <PageHeader
          className="min-w-0 flex-1 border-b-0 pl-1.5 sm:pl-2"
          title={IMPORT_SKILLS_COPY.title}
          icon={<Import />}
        />
      </div>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full min-w-0 max-w-3xl gap-6 px-4 py-6 sm:px-6">
          {phase === "choose" || phase === "refused" ? (
            <p className="max-w-xl text-[13px] text-muted-foreground">{IMPORT_SKILLS_COPY.lead}</p>
          ) : null}
          {body}
        </div>
      </div>
    </div>
  );
}

/** ZIP file | Git URL, the source's form, the layouts note and today's count (§ 8.1). */
function SourceChooser({
  source,
  onSourceChange,
  allowedHosts,
  today,
  maxBytes,
  url,
  onUrlChange,
  gitRef,
  onRefChange,
  onFile,
  onRead,
  busy,
}: {
  source: "zip" | "git";
  onSourceChange: (source: "zip" | "git") => void;
  allowedHosts: readonly string[];
  today: { count: number; limit: number } | null;
  maxBytes: number | null | undefined;
  url: string;
  onUrlChange: (url: string) => void;
  gitRef: string;
  onRefChange: (ref: string) => void;
  onFile: (file: File) => void;
  onRead: () => void;
  busy: boolean;
}) {
  const limit = formatBytes(maxBytes ?? STORE_SKILL_LIMITS.importBytes);
  return (
    <div className="grid gap-4">
      <Tabs
        value={source}
        onValueChange={(next) => {
          if ((next === "zip" || next === "git") && next !== source) onSourceChange(next);
        }}
        data-testid="import-skills-source"
        className="gap-4"
      >
        <TabsList aria-label={IMPORT_SKILLS_COPY.sourceLabel}>
          <TabsTrigger value="zip" data-testid="import-skills-source-zip">
            {IMPORT_SKILLS_COPY.zip}
          </TabsTrigger>
          <TabsTrigger value="git" data-testid="import-skills-source-git">
            {IMPORT_SKILLS_COPY.git}
          </TabsTrigger>
        </TabsList>
        <TabsContent value={source}>
          {source === "zip" ? (
            <ImportDropzone
              maxBytes={maxBytes}
              disabled={busy}
              onFile={onFile}
              accept=".zip"
              hint={IMPORT_SKILLS_COPY.dropHint(limit)}
            />
          ) : (
            <GitForm
              allowedHosts={allowedHosts}
              url={url}
              onUrlChange={onUrlChange}
              gitRef={gitRef}
              onRefChange={onRefChange}
              onRead={onRead}
              busy={busy}
            />
          )}
        </TabsContent>
      </Tabs>
      <div className="grid gap-1 text-[12px] text-muted-foreground">
        <p>{IMPORT_SKILLS_COPY.layouts}</p>
        {today ? <p className="tabular-nums">{IMPORT_SKILLS_COPY.today(today.count, today.limit)}</p> : null}
      </div>
    </div>
  );
}

function GitForm({
  allowedHosts,
  url,
  onUrlChange,
  gitRef,
  onRefChange,
  onRead,
  busy,
}: {
  allowedHosts: readonly string[];
  url: string;
  onUrlChange: (url: string) => void;
  gitRef: string;
  onRefChange: (ref: string) => void;
  onRead: () => void;
  busy: boolean;
}) {
  const base = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const urlId = `import-skills-url-${base}`;
  const refId = `import-skills-ref-${base}`;
  const hostsHint = allowedHosts.length > 0 ? IMPORT_SKILLS_COPY.allowedSites(allowedHosts) : undefined;
  const error = gitUrlError(url, allowedHosts) ?? undefined;
  const ready = url.trim() !== "" && !error && !"https://".startsWith(url.trim().toLowerCase());
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready && !busy) onRead();
  };
  return (
    <form noValidate onSubmit={submit} className="grid gap-4">
      <FormField id={urlId} label={IMPORT_SKILLS_COPY.repository} hint={hostsHint} error={error}>
        <Input
          id={urlId}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          data-testid="import-skills-url"
          placeholder={IMPORT_SKILLS_COPY.repositoryPlaceholder}
          value={url}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(urlId, error, hostsHint)}
          onChange={(e) => onUrlChange(e.target.value)}
          className="font-mono text-sm max-lg:h-11 max-lg:text-base"
        />
      </FormField>
      <FormField id={refId} label={IMPORT_SKILLS_COPY.ref}>
        <Input
          id={refId}
          autoComplete="off"
          spellCheck={false}
          maxLength={100}
          data-testid="import-skills-ref"
          placeholder={IMPORT_SKILLS_COPY.refPlaceholder}
          value={gitRef}
          onChange={(e) => onRefChange(e.target.value)}
          className="font-mono text-sm max-lg:h-11 max-lg:text-base sm:max-w-60"
        />
      </FormField>
      <div className="flex justify-end">
        <Button type="submit" data-testid="import-skills-read" disabled={!ready || busy} className={TOUCH}>
          {busy ? <Spinner /> : null}
          {IMPORT_SKILLS_COPY.read}
        </Button>
      </div>
    </form>
  );
}

/** Uploading {filename}, a bar and Cancel (the 07.26 progress block, § 8.2). */
function UploadProgress({
  name,
  fraction,
  onCancel,
}: {
  name: string;
  fraction: number;
  onCancel: () => void;
}) {
  const percent = Math.max(0, Math.min(100, Math.round(fraction * 100)));
  return (
    <div
      data-testid="import-skills-progress"
      data-phase="uploading"
      aria-live="polite"
      className="grid gap-3 rounded-xl border bg-card p-5"
    >
      <p className="truncate font-semibold text-sm">
        {IMPORT_SKILLS_COPY.uploading(middleEllipsis(name, 40))}
      </p>
      <div
        role="progressbar"
        aria-label={IMPORT_SKILLS_COPY.uploadProgress}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-150 ease-linear motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="flex justify-end">
        <Button type="button" size="sm" variant="ghost" className={TOUCH} onClick={onCancel}>
          {IMPORT_SKILLS_COPY.cancel}
        </Button>
      </div>
    </div>
  );
}

/** Reading {what}… and that the person may leave (§ 8.2). */
function ReadingBlock({ label }: { label: string }) {
  return (
    <div
      data-testid="import-skills-progress"
      data-phase="reading"
      aria-live="polite"
      className="grid gap-3 rounded-xl border bg-card p-5"
    >
      <p className="flex min-w-0 items-center gap-2 font-semibold text-sm">
        <Spinner className="size-4 shrink-0" />
        <span className="min-w-0 truncate">{IMPORT_SKILLS_COPY.reading(middleEllipsis(label, 60))}</span>
      </p>
      <p className="text-[12px] text-muted-foreground">{IMPORT_SKILLS_COPY.readingLeave}</p>
    </div>
  );
}

/** A refusal (§ 8.3): its sentence, announced, and one way on. */
function ImportSkillsRefused({
  refusal,
  hosts,
  source,
  onRetry,
}: {
  refusal: { code: ImportSkillsRefusalCode; size?: number; host?: string };
  hosts: readonly string[];
  source: "zip" | "git";
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="import-skills-refused"
      data-code={refusal.code}
      className="grid gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4"
    >
      <p className="flex items-start gap-2 text-sm">
        <CircleX aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
        <span className="min-w-0 break-words">
          {importRefusalSentence(refusal.code, { size: refusal.size, host: refusal.host, hosts })}
        </span>
      </p>
      <div>
        <Button type="button" size="sm" variant="outline" className={TOUCH} onClick={onRetry}>
          {source === "zip" ? IMPORT_SKILLS_COPY.chooseAnother : IMPORT_SKILLS_COPY.tryAnother}
        </Button>
      </div>
    </div>
  );
}
