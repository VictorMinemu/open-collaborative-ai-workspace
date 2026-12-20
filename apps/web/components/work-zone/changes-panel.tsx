"use client";

import {
  type DiffFile,
  SESSION_FILE_LOOKUP_LIMITS,
  type WorkSession,
  type WorkSessionChanges,
  type WorkSessionDiff,
  type WorkSessionFileLookupResult,
} from "@ocw/contracts";
import { ChevronRight, FileDiff, GitBranch, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FolderStatusCard } from "@/components/local-folders/folder-session-status";
import { useFolderStatus } from "@/components/local-folders/folder-status-provider";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { useDesktop } from "@/lib/desktop";
import { cn, relativeTime } from "@/lib/utils";
import { useWorkSessionFiles } from "@/lib/work-session-files";
import { useDiff } from "@/lib/workzone-queries";
import { type EditorScope, OpenInEditor } from "./open-in-editor";
import { type CodeLine, type ParsedFile, parsePatch, permittedFiles, splitRows } from "./patch-rows";

export { parsePatch, splitRows } from "./patch-rows";

const STATUS_LETTER: Record<DiffFile["status"], { letter: string; tone: string }> = {
  added: { letter: "A", tone: "text-success-text" },
  untracked: { letter: "U", tone: "text-success-text" },
  modified: { letter: "M", tone: "text-warning" },
  deleted: { letter: "D", tone: "text-destructive" },
  renamed: { letter: "R", tone: "text-primary" },
  copied: { letter: "C", tone: "text-primary" },
  unmerged: { letter: "!", tone: "text-destructive" },
};

/** Files changed on the device's working tree + unified diff (fetched live from the device). */
interface ChangesProps {
  sessionId: string;
  live: WorkSessionChanges | null;
  deviceOnline: boolean;
  privateFolder?: boolean;
  editor?: (EditorScope & { canMention: boolean }) | undefined;
  repository?: Pick<WorkSession, "projectId" | "projectName">;
}
export function ChangesPanel(props: ChangesProps) {
  const { bySession } = useFolderStatus();
  const status = bySession.get(props.sessionId);
  if (status)
    return <FolderStatusCard key={status.preparationId} status={status} serviceOnline={props.deviceOnline} />;
  if (props.privateFolder)
    return <p className="text-sm">The original computer owner reviews returned changes in Devices.</p>;
  return <WorkingTreeChanges key={props.sessionId} {...props} />;
}
/** Current servers explicitly invalidate the scoped query on every changes
 * event. A legacy live snapshot can also request a read, exactly once per newer timestamp. */
export function newerObservation(last: string | undefined, live: WorkSessionChanges | null) {
  return !!live && (!last || Date.parse(live.at) > Date.parse(last));
}

export function patchChoice(data: WorkSessionDiff, file: DiffFile) {
  return {
    path: file.path,
    revision: JSON.stringify([
      data.projectLocalId,
      data.baseState,
      data.baseSha,
      data.headSha,
      data.branch,
      file.oldPath,
      file.status,
    ]),
  };
}
type Choice = ReturnType<typeof patchChoice>;

export function matchingChoice(
  choice: Choice,
  data: WorkSessionDiff,
  mapped: readonly Pick<DiffFile, "path">[],
) {
  const current = data.files.find((file) => file.path === choice.path);
  return (
    !!current &&
    mapped.some((file) => file.path === choice.path) &&
    patchChoice(data, current).revision === choice.revision
  );
}

/** The caller selects an authenticated diff row. Patch headers, old names and
 * deleted entries never supply a lookup target. */
export function changedEditorPath(files: readonly DiffFile[], path: string) {
  const file = permittedFiles(files).find((f) => f.path === path);
  return file && file.status !== "deleted" ? file.path : null;
}
export function exactChangedHandle(files: WorkSessionFileLookupResult["files"], path: string) {
  const hits = files.filter((f) => f.path === path);
  return hits.length === 1 ? hits[0]!.handle : null;
}
type ChangedScope = NonNullable<ChangesProps["editor"]>;
export function sameEditorScope(selected: ChangedScope, active: ChangesProps["editor"]) {
  return (
    !!active &&
    selected.scope === active.scope &&
    selected.checkoutGeneration === active.checkoutGeneration &&
    selected.canMention === active.canMention &&
    !!active.scope.viewer &&
    active.scope.current() &&
    !active.scope.signal.aborted
  );
}
function ChangedEditor({ editor, path }: { editor: ChangedScope; path: string }) {
  const { scope, checkoutGeneration, canMention } = editor;
  const { state, change, select } = useWorkSessionFiles(scope, checkoutGeneration, canMention);
  useEffect(() => {
    change(path.slice(0, SESSION_FILE_LOOKUP_LIMITS.maxPrefixChars));
  }, [path, change]);
  useEffect(() => {
    if (state.status !== "ready") return;
    const handle = exactChangedHandle(state.files, path);
    if (handle) void select(handle);
  }, [state, path, select]);
  return state.status === "selected" && state.file.path === path ? (
    <OpenInEditor
      key={state.file.handle}
      scope={scope}
      checkoutGeneration={checkoutGeneration}
      file={state.file}
    />
  ) : null;
}

function WorkingTreeChanges({ sessionId, live, deviceOnline, repository, editor }: ChangesProps) {
  const desktop = useDesktop();
  const diff = useDiff(sessionId, deviceOnline);
  const { refetch, isFetching } = diff;
  const denied = [401, 403, 404].some((status) => isApiError(diff.error, status));
  const observed = useRef(live?.at);
  const pending = newerObservation(observed.current, live);
  useEffect(() => {
    if (!live || !newerObservation(observed.current, live) || isFetching || !deviceOnline || denied) return;
    observed.current = live.at;
    void refetch();
  }, [live, isFetching, deviceOnline, denied, refetch]);

  // Keep only the presentation preference and exact file identity while a fresh
  // authorization is pending. No filename or previous patch is rendered then.
  const data = deviceOnline && !pending && !isFetching && !diff.isError ? diff.data : undefined;
  const [choice, choose] = useState<Choice | null>(null);
  const [layout, setLayout] = useState<Layout>("unified");
  const parsed = useMemo(() => (data ? parsePatch(data.patch, data.files) : []), [data]);
  const valid = choice && data && matchingChoice(choice, data, parsed) ? choice : null;
  useEffect(() => {
    if (choice && !valid && (data || !deviceOnline || diff.isError)) choose(null);
  }, [choice, valid, data, deviceOnline, diff.isError]);
  return (
    <div className="grid min-w-0 gap-3" data-testid="changes-panel" aria-busy={isFetching || pending}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="min-w-0 flex-1 font-medium text-sm">Working-copy changes</h3>
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto shrink-0 max-lg:size-[44px]"
          aria-label="Refresh changes"
          data-testid="refresh-diff"
          disabled={!deviceOnline || isFetching || denied}
          onClick={() => void refetch()}
        >
          <RefreshCw className={cn(isFetching && "motion-safe:animate-spin")} />
        </Button>
      </div>
      {!deviceOnline ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
          The device is offline. Changes appear when it reconnects.
        </p>
      ) : diff.isError ? (
        <p role="alert" className="rounded-lg bg-destructive/8 px-3 py-2 text-destructive text-sm">
          {denied
            ? "Changes are no longer available for this session."
            : isApiError(diff.error, 409)
              ? "Working copy unavailable. Check the project on the device, then refresh."
              : "Could not load changes. Try refreshing."}
        </p>
      ) : !data ? (
        <div className="grid min-w-0 gap-2">
          <span className="sr-only">Checking the working copy</span>
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-40" />
        </div>
      ) : (
        <Comparison
          editor={
            desktop?.sessionEditor && editor?.scope.id === sessionId && editor.scope.current()
              ? editor
              : undefined
          }
          data={data}
          repository={repository}
          parsed={parsed}
          choice={valid}
          choose={choose}
          layout={layout}
          setLayout={setLayout}
        />
      )}
    </div>
  );
}

function Comparison({
  editor,
  data,
  repository,
  parsed,
  choice,
  choose,
  layout,
  setLayout,
}: {
  data: WorkSessionDiff;
  editor: ChangesProps["editor"];
  repository: ChangesProps["repository"];
  parsed: ParsedFile[];
  choice: Choice | null;
  choose: (choice: Choice) => void;
  layout: Layout;
  setLayout: (layout: Layout) => void;
}) {
  const files = useMemo(() => permittedFiles(data.files), [data.files]);
  // Start at the first patch in server order. Move focus only after an explicit selection.
  const [selection, setSelection] = useState(0);
  const [target, setTarget] = useState<{ file: DiffFile; editor: ChangedScope; attempt: number } | null>(
    null,
  );
  // Never resolve the old row's name against a replacement checkout.
  const activeTarget =
    target && sameEditorScope(target.editor, editor) && files.includes(target.file) ? target : null;
  useLayoutEffect(() => {
    if (target && !activeTarget) setTarget(null);
  }, [target, activeTarget]);
  function selectEditor(file: DiffFile) {
    if (!editor || !changedEditorPath(data.files, file.path)) return setTarget(null);
    setTarget((previous) => ({ file, editor, attempt: (previous?.attempt ?? 0) + 1 }));
  }
  const current = parsed.find((file) => file.path === choice?.path) ?? parsed[0];
  const destinations = useMemo(() => new Set(parsed.map((f) => f.path)), [parsed]);
  const { branch, headSha, truncated } = data;
  const unmatched =
    files.length !== data.files.length ||
    (!!data.patch && (parsed.length === 0 || parsed.length < data.patch.split("\ndiff --git ").length));
  const added = files.reduce((n, f) => n + f.additions, 0);
  const removed = files.reduce((n, f) => n + f.deletions, 0);
  const dirty = data.dirty || data.files.length > 0 || data.patch.length > 0;
  const clean = data.dirty === false && !dirty && !truncated;
  const noGit = projectHasNoGit(data, null);
  const unborn = data.baseState === "unborn";
  return (
    <>
      <dl className="grid min-w-0 gap-2 rounded-lg border bg-muted/25 p-3 text-sm">
        {repository?.projectId ? (
          <div className="min-w-0">
            <dt className="text-muted-foreground text-xs">Repository</dt>
            <dd className="break-words font-medium [overflow-wrap:anywhere]">{repository.projectName}</dd>
          </div>
        ) : null}
        {!noGit ? (
          <>
            <div className="min-w-0">
              <dt className="flex items-center gap-1 text-muted-foreground text-xs">
                <GitBranch className="size-3.5" aria-hidden />
                Branch
              </dt>
              <dd className="font-mono text-xs [overflow-wrap:anywhere]">
                {branch ?? (headSha ? "Detached HEAD" : "Branch unknown")}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground text-xs">At session start</dt>
              <dd className="font-mono text-xs [overflow-wrap:anywhere]">
                {data.baseState === "commit"
                  ? data.baseSha
                  : unborn
                    ? "No commits at start"
                    : "Unknown starting commit"}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground text-xs">Current commit</dt>
              <dd className="font-mono text-xs [overflow-wrap:anywhere]">
                {headSha ?? (unborn ? "No commits yet" : "Current commit unknown")}
              </dd>
            </div>
          </>
        ) : null}
      </dl>
      {noGit ? (
        <NoGitState />
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
            <p className="font-medium">
              {data.conflict
                ? "Unresolved conflicts"
                : dirty
                  ? "Uncommitted changes"
                  : clean
                    ? "Working copy is clean"
                    : "Working copy status unknown"}
            </p>
            {files.length ? (
              <span className="ml-auto font-mono text-xs">
                <span className="text-success-text">+{added}</span>{" "}
                <span className="text-destructive">−{removed}</span>
              </span>
            ) : null}
          </div>
          {truncated ? (
            <p className="rounded-md border px-3 py-2 text-muted-foreground text-xs">
              Partial results. Some files or patch lines may be missing.
            </p>
          ) : null}
          {unmatched ? (
            <p className="text-xs text-muted-foreground" role="status">
              Patch unavailable for unmatched or incomplete sections. Refresh to check again.
            </p>
          ) : null}
          {files.length ? (
            <ul aria-label="Changed files" className="grid min-w-0 gap-0.5 rounded-lg border p-1">
              {files.map((f) => {
                const status = STATUS_LETTER[f.status];
                const content = (
                  <>
                    <span aria-hidden className={cn("w-3 shrink-0 font-semibold", status.tone)}>
                      {status.letter}
                    </span>
                    <span className="min-w-0 flex-1 break-all">
                      <span
                        className={
                          f.status === "untracked" ? "block font-sans text-muted-foreground" : "sr-only"
                        }
                      >
                        {f.status[0]?.toUpperCase()}
                        {f.status.slice(1)}{" "}
                      </span>
                      {f.oldPath ? <span className="block text-muted-foreground">{f.oldPath} → </span> : null}
                      {f.path}
                    </span>
                    <span className="text-success-text">+{f.additions}</span>
                    <span className="text-destructive">−{f.deletions}</span>
                  </>
                );
                const rowClass =
                  "flex min-h-11 min-w-0 flex-wrap items-center gap-2 rounded-md px-2 py-1.5 font-mono text-xs";
                return (
                  <li key={f.path} className="min-w-0" data-testid="changed-file">
                    {destinations.has(f.path) ? (
                      <a
                        href={`#diff-${encodeURIComponent(f.path)}`}
                        aria-current={current?.path === f.path ? "location" : undefined}
                        onClick={(event) => {
                          event.preventDefault();
                          choose(patchChoice(data, f));
                          selectEditor(f);
                          setSelection((value) => value + 1);
                        }}
                        className={cn(
                          rowClass,
                          "hover:bg-accent/60 focus-visible:outline-2",
                          current?.path === f.path && "bg-muted",
                        )}
                      >
                        {content}
                      </a>
                    ) : editor && f.status !== "deleted" ? (
                      <button
                        type="button"
                        className={cn(
                          rowClass,
                          "w-full text-left hover:bg-accent/60 focus-visible:outline-2",
                        )}
                        onClick={() => selectEditor(f)}
                      >
                        {content}
                        <span className="w-full text-muted-foreground text-xs">Patch unavailable</span>
                      </button>
                    ) : (
                      <div className={rowClass}>
                        {content}
                        <span className="w-full text-muted-foreground text-xs">Patch unavailable</span>
                      </div>
                    )}
                    {activeTarget?.file === f && f.status !== "deleted" ? (
                      <ChangedEditor key={activeTarget.attempt} editor={activeTarget.editor} path={f.path} />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          <div className="grid min-w-0 gap-3">
            {current ? (
              <FileDiffView
                key={`${current.path}:${selection}`}
                file={current}
                focusOnMount={selection > 0}
                layout={layout}
                setLayout={setLayout}
              />
            ) : null}
          </div>
          <p className="text-center text-muted-foreground text-xs">
            Updated {relativeTime(data.generatedAt)}
          </p>
        </>
      )}
    </>
  );
}

/** The device said the project has no git repository (the latest diff wins over the last live changes). */
export function projectHasNoGit(diff: WorkSessionDiff | undefined, live: WorkSessionChanges | null): boolean {
  return diff ? diff.git === false : live?.git === false;
}

/** A project without git: the session works, its changes are not tracked. */
export function NoGitState() {
  return (
    <div className="rounded-lg border border-dashed px-4 py-6 text-center" data-testid="changes-no-git">
      <FileDiff className="mx-auto mb-2 size-5 text-muted-foreground" />
      <p className="font-medium text-sm">No git</p>
      <p className="mt-0.5 text-muted-foreground text-xs">
        This project has no git repository, so changes are not tracked here. Run git init in it to see diffs.
      </p>
    </div>
  );
}

const TOKEN_RE =
  /(\/\/.*$|#(?!include).*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(const|let|var|function|return|import|export|from|default|if|else|for|while|class|interface|type|extends|async|await|new|true|false|null|undefined|def|self|public|private|static)\b|\b(\d+(?:\.\d+)?)\b/g;

function highlight(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    const cls = m[1]
      ? "text-muted-foreground italic"
      : m[2]
        ? "text-emerald-700 dark:text-emerald-300"
        : m[3]
          ? "text-violet-700 dark:text-violet-300"
          : "text-amber-700 dark:text-amber-300";
    out.push(
      <span key={i} className={cls}>
        {m[0]}
      </span>,
    );
    last = i + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function PatchCode({ line }: { line: CodeLine }) {
  return (
    <td className="whitespace-pre px-3 align-top">
      <span className="sr-only">
        {line.kind === "add" ? "Added" : line.kind === "del" ? "Deleted" : "Context"}{" "}
      </span>
      <span
        aria-hidden
        className={cn(
          "mr-2 select-none",
          line.kind === "add" && "text-success-text",
          line.kind === "del" && "text-destructive",
        )}
      >
        {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
      </span>
      {line.text.length > 2048 ? line.text : highlight(line.text)}
      {line.noNewline ? (
        <span className="block text-muted-foreground italic">No newline at end of file</span>
      ) : null}
    </td>
  );
}

function LineNumber({ side, number }: { side: "Old" | "New"; number: number | undefined }) {
  return (
    <td className="w-10 select-none border-r px-2 text-right align-top text-muted-foreground">
      {number !== undefined ? (
        <>
          <span className="sr-only">
            {side} line {number}
          </span>
          <span aria-hidden>{number}</span>
        </>
      ) : null}
    </td>
  );
}

function Side({ side, line }: { side: "Old" | "New"; line: CodeLine | undefined }) {
  if (!line)
    return (
      <td colSpan={2} data-empty={side.toLowerCase()} className="bg-muted/60">
        <span className="sr-only">{side === "Old" ? "No old line" : "No new line"}</span>
      </td>
    );
  return (
    <>
      <LineNumber side={side} number={side === "Old" ? line.oldNo : line.newNo} />
      <PatchCode line={line} />
    </>
  );
}

type Layout = "unified" | "split";
function Heading({ text, columns }: { text: string; columns: number }) {
  return (
    <tr className="bg-primary/6 text-muted-foreground">
      <td colSpan={columns} className="whitespace-pre px-3 py-0.5">
        {text}
      </td>
    </tr>
  );
}

export function PatchTable({ file, layout }: { file: ParsedFile; layout: Layout }) {
  const split = layout === "split";
  return (
    <table
      data-testid="patch-table"
      data-layout={layout}
      aria-label={split ? "Side by side changes" : "Unified changes"}
      className="w-full border-collapse font-mono text-xs leading-[1.55]"
    >
      {split ? (
        <thead>
          <tr className="border-b text-muted-foreground">
            <th colSpan={2} className="border-r px-3 py-1 text-left">
              Before
            </th>
            <th colSpan={2} className="px-3 py-1 text-left">
              After
            </th>
          </tr>
        </thead>
      ) : null}
      <tbody>
        {split
          ? splitRows(file.lines).map(({ heading, left, right }) =>
              heading ? (
                <Heading key={heading} columns={4} text={heading} />
              ) : (
                <tr
                  key={`${left?.oldNo}:${right?.newNo}`}
                  data-old-line={left?.oldNo}
                  data-new-line={right?.newNo}
                  className={cn(
                    "[&>td:nth-child(2)]:border-r",
                    left?.kind === "del" && "[&>td:nth-child(-n+2)]:bg-destructive/10",
                    right?.kind === "add" && "[&>td:nth-last-child(-n+2)]:bg-success/10",
                  )}
                >
                  <Side side="Old" line={left} />
                  <Side side="New" line={right} />
                </tr>
              ),
            )
          : file.lines.map((line) =>
              line.kind === "hunk" ? (
                <Heading key={line.text} columns={3} text={line.text} />
              ) : (
                <tr
                  key={`${line.oldNo}:${line.newNo}`}
                  data-old-line={line.oldNo}
                  data-new-line={line.newNo}
                  className={cn(
                    line.kind === "add" && "bg-success/10",
                    line.kind === "del" && "bg-destructive/10",
                  )}
                >
                  <LineNumber side="Old" number={line.oldNo} />
                  <LineNumber side="New" number={line.newNo} />
                  <PatchCode line={line} />
                </tr>
              ),
            )}
      </tbody>
    </table>
  );
}

interface PatchAnchor {
  side: "old" | "new";
  line: string;
  offset: number;
}

function readAnchor(view: HTMLDivElement): PatchAnchor | null {
  const top = view.getBoundingClientRect().top;
  for (const row of view.querySelectorAll<HTMLElement>("[data-old-line],[data-new-line]")) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= top + 1) continue;
    const { oldLine, newLine } = row.dataset;
    return { side: newLine ? "new" : "old", line: newLine ?? oldLine!, offset: rect.top - top };
  }
  return null;
}

function FileDiffView({
  file,
  focusOnMount,
  layout,
  setLayout,
}: {
  file: ParsedFile;
  focusOnMount: boolean;
  layout: Layout;
  setLayout: (layout: Layout) => void;
}) {
  const [open, setOpen] = useState(true);
  const title = useRef<HTMLButtonElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const anchor = useRef<PatchAnchor | null>(null);
  const name = useId();
  useLayoutEffect(() => {
    if (focusOnMount) title.current?.focus();
  }, [focusOnMount]);
  useLayoutEffect(() => {
    const current = anchor.current;
    anchor.current = null;
    const region = view.current;
    if (!current || !region) return;
    const row = region.querySelector(
      `[data-layout="${layout}"] [data-${current.side}-line="${current.line}"]`,
    );
    if (row)
      region.scrollTop +=
        row.getBoundingClientRect().top - region.getBoundingClientRect().top - current.offset;
  }, [layout]);
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border" data-testid="file-diff">
      <button
        ref={title}
        type="button"
        id={`diff-${encodeURIComponent(file.path)}`}
        aria-controls={`patch-${encodeURIComponent(file.path)}`}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-11 w-full items-center gap-2 border-b bg-muted/40 px-3 py-2 text-left font-mono text-xs hover:bg-muted/70 focus-visible:outline-2 focus-visible:-outline-offset-2"
        aria-expanded={open}
      >
        <ChevronRight
          aria-hidden
          className={cn("size-3.5 shrink-0 motion-safe:transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 break-all">{file.path}</span>
      </button>
      <div hidden={!open} id={`patch-${encodeURIComponent(file.path)}`}>
        {file.kind === "text" ? (
          <>
            <fieldset className="flex min-w-0 flex-wrap gap-1 border-b p-1">
              <legend className="sr-only">Patch layout</legend>
              {(["unified", "split"] as const).map((key) => (
                <label
                  key={key}
                  className={cn(
                    "relative inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center rounded-md px-3 text-[13px] font-medium has-focus-visible:ring-2 has-focus-visible:ring-ring lg:min-h-8",
                    key === layout
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <input
                    type="radio"
                    name={name}
                    value={key}
                    checked={layout === key}
                    className="absolute inset-0 size-full cursor-pointer opacity-0"
                    onChange={() => {
                      anchor.current = view.current ? readAnchor(view.current) : null;
                      setLayout(key);
                    }}
                  />
                  {key === "unified" ? "Unified" : "Side by side"}
                </label>
              ))}
            </fieldset>
            <div
              ref={view}
              role="region"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need to scroll wide patch lines.
              tabIndex={0}
              aria-label={`Patch for ${file.path}`}
              className="scrollbar-thin max-h-[48dvh] min-w-0 overflow-x-auto overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2"
            >
              {open ? <PatchTable file={file} layout={layout} /> : null}
            </div>
          </>
        ) : (
          <p className="p-3 text-sm text-muted-foreground">
            {file.kind === "binary"
              ? "Binary file. A text comparison is unavailable."
              : "Only file metadata changed."}
          </p>
        )}
      </div>
    </div>
  );
}
