"use client";

import { KeyRound, RotateCcw, Save, TriangleAlert } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { PreviewButton } from "@/components/memory/growth/overflow";
import { MemoryDiff } from "@/components/memory/memory-diff";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { isDirty } from "@/lib/memory-draft";
import { secretHeadline, utf8Bytes } from "@/lib/memory-edit";
import {
  type DraftView,
  draftsOf,
  initialDraftText,
  isNewerVersion,
  saveDraft,
  type TextDraftPort,
  type TextEditorWords,
  type TextFileAdapter,
  type TextProblem,
  type TextReadResult,
  type TextSecretMode,
  type TextVersion,
  type TextWriteResult,
  testIdsOf,
  wordsOf,
} from "@/lib/text-file-adapter";
import { goToLine, setSecretLines, useCodeMirror } from "@/lib/use-codemirror";
import { cn } from "@/lib/utils";

/**
 * The one text editor of every root (07.25 D-08, D-26, D-27, D-39; UI-SPEC § 4), moved out of memory's editor
 * (Phase 07.2, 07.2-12) with its layout, words and behaviour: CodeMirror, the dirty draft (which outlives this
 * component in its root's draft store), Cmd/Ctrl+S, the browser's own question on closing a dirty tab, the version
 * conflict (the adapter reads the current text, then Keep mine / Use theirs) and the secret strip (red and final on a
 * `refuse` root, amber with Save anyway on a `warn` one). A root plugs in through its `TextFileAdapter`; memory's
 * wrapper (`MemoryEditor`) passes memory's words and test ids, so memory looks exactly as before.
 *
 * Loaded only through `next/dynamic` by its hosts, so reading a file never loads CodeMirror.
 */

export interface TextFileEditorProps<V = unknown> {
  adapter: TextFileAdapter<V>;
  /** The file's name in sentences ("notes.txt"; memory: its path). */
  name: string;
  /** The loaded text and its version (where a new draft starts). */
  text: string;
  version: TextVersion;
  /** The newest version the host knows of; a newer one than the draft's base shows the amber strip. */
  latestVersion?: TextVersion | null;
  /** Stacked and split layouts: the action row sits under the host's header (h-14, 44 px buttons). */
  compact: boolean;
  /** Wide layout: the host header's slot for "Unsaved changes", Cancel and Save. */
  actionsSlot?: HTMLElement | null;
  onSaved?: (result: TextWriteResult<V>) => void;
  /** Leaves Edit (already confirmed when the draft was dirty). */
  onLeave: () => void;
  /** Use theirs in a conflict: the current text the person chose, so the host shows it (then `onLeave`). */
  onUseTheirs?: ((theirs: TextReadResult) => void) | undefined;
  /** Escape outside the text leaves Edit (asking first when dirty). Memory never had it. */
  escapeLeaves?: boolean;
  /** A strip under the actions (Edit a copy's "You're editing a copy…"). */
  notice?: ReactNode;
}

const isApple = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const WARNING =
  "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200";
const BLOCKING =
  "border-red-200 bg-red-50 text-red-800 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300";

const LANGUAGE_NAMES = { markdown: "Markdown", plain: "Text" } as const;

/**
 * Reads a slice of a root's draft store. The server snapshot is the live state too: the editor only ever renders on
 * the client (lazy, `ssr: false`), and the static-markup tests seed the store before rendering.
 */
function useDraftSlice<T>(port: TextDraftPort, select: (s: DraftView) => T): T {
  const get = () => select(port.getState());
  return useSyncExternalStore(port.subscribe, get, get);
}

/** What Escape on the editor does: CodeMirror keeps its own Escape inside the text; outside it leaves or asks. */
export function editorEscape(input: {
  dirty: boolean;
  insideContent: boolean;
  enabled: boolean;
}): "ignore" | "ask" | "leave" {
  if (!input.enabled || input.insideContent) return "ignore";
  return input.dirty ? "ask" : "leave";
}

export function TextFileEditor<V = unknown>({
  adapter,
  name,
  text,
  version,
  latestVersion,
  compact,
  actionsSlot = null,
  onSaved,
  onLeave,
  onUseTheirs,
  escapeLeaves = true,
  notice,
}: TextFileEditorProps<V>) {
  const drafts = draftsOf(adapter);
  const words = wordsOf(adapter);
  const ids = testIdsOf(adapter);
  const language = adapter.language ?? "markdown";
  const key = adapter.key;

  const draft = useDraftSlice(drafts, (s) => (s.draft?.key === key ? s.draft : null));
  const pending = useDraftSlice(drafts, (s) => s.pending);
  const [problem, setProblem] = useState<TextProblem | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A draft for this file survives a remount (browser back and forward); otherwise one starts from the loaded version.
  const initial = useRef(initialDraftText(key, text, drafts));
  useEffect(() => {
    const current = drafts.getState().draft;
    if (current?.key === key) return;
    drafts.start({ key, baseVersion: version, original: text });
  }, [key, version, text, drafts]);

  const host = useRef<HTMLDivElement>(null);
  const saveRef = useRef<() => void>(() => {});
  const { view } = useCodeMirror(host, {
    doc: initial.current,
    label: words.editorLabel(name),
    language,
    readOnly: saving,
    onChange: (doc) => drafts.getState().update(doc),
    onSave: () => saveRef.current(),
  });

  // Entering Edit focuses the editor at the start of the document (UI-SPEC "Focus management").
  useEffect(() => {
    if (!view) return;
    view.dispatch({ selection: { anchor: 0 } });
    view.focus();
  }, [view]);

  const content = draft?.content ?? text;
  const move = adapter.splitPreview?.(content);
  const dirty = isDirty(draft);
  const baseVersion = draft?.baseVersion ?? version;
  const conflict = problem?.kind === "conflict" ? problem.theirs : null;

  async function persist(expected: TextVersion, acknowledgeSecrets = false) {
    const current = drafts.getState().draft;
    if (!current || current.key !== key || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    const outcome = await saveDraft(
      adapter,
      {
        text: current.content,
        baseVersion: expected,
        ...(acknowledgeSecrets ? { acknowledgeSecrets: true } : {}),
      },
      name,
    );
    savingRef.current = false;
    setSaving(false);
    if (outcome.ok) {
      setProblem(null);
      if (view && mounted.current) {
        setSecretLines(view, []);
        if (adapter.splitPreview && outcome.result.text !== current.content) {
          view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: outcome.result.text } });
        }
      }
      drafts.getState().clear();
      if (words.savedToast) toast.success(words.savedToast({ name, result: outcome.result }));
      if (mounted.current) onSaved?.(outcome.result);
      return;
    }
    setProblem(outcome.problem);
    if (outcome.problem.kind === "secret" && view) setSecretLines(view, outcome.problem.lines);
  }

  const onSave = () => {
    if (!dirty || conflict) return;
    void persist(baseVersion);
  };
  saveRef.current = onSave;

  // Cmd/Ctrl+S also works while focus is on the toolbar (the editor's own keymap handles it inside the editor).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      saveRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Closing or reloading the tab with unsaved changes asks the browser's own question.
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty]);

  // The conflict heading takes focus when the view opens (the alert is announced).
  const conflictHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (conflict) conflictHeading.current?.focus();
  }, [conflict]);

  const keepMine = () => {
    if (!conflict) return;
    void persist(conflict.version);
  };
  const useTheirs = () => {
    const theirs = conflict;
    drafts.getState().clear();
    setProblem(null);
    if (theirs) onUseTheirs?.(theirs);
    onLeave();
  };

  // Escape outside the text leaves Edit, asking first when dirty (the host's own Escape never sees it then).
  const root = useRef<HTMLDivElement>(null);
  const onRootKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    const target = e.target instanceof Element ? e.target : null;
    // Portalled content (the discard question) bubbles here through React; it is not the editor's.
    if (!target || !root.current?.contains(target) || drafts.getState().pending) return;
    const act = editorEscape({
      dirty,
      insideContent: !!target.closest(".cm-content"),
      enabled: escapeLeaves,
    });
    if (act === "ignore") return;
    e.preventDefault();
    e.stopPropagation();
    drafts.getState().guard(onLeave);
  };

  const bytes = utf8Bytes(content);
  const newer =
    !conflict &&
    latestVersion !== undefined &&
    latestVersion !== null &&
    isNewerVersion(latestVersion, baseVersion)
      ? latestVersion
      : null;

  const actions = (
    <div
      data-testid={ids.actions}
      className={cn(
        "flex items-center gap-2",
        compact ? "h-14 shrink-0 justify-between border-b px-4" : "ml-auto shrink-0",
      )}
    >
      <span role="status" className="inline-flex items-center gap-1.5 text-muted-foreground text-xs">
        {dirty ? (
          <>
            <span aria-hidden className="size-1.5 rounded-full bg-amber-500" />
            Unsaved changes
          </>
        ) : null}
      </span>
      <span className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="max-lg:h-11"
          disabled={saving}
          onClick={() => drafts.getState().guard(onLeave)}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          className="max-lg:h-11"
          data-testid={ids.save ?? undefined}
          disabled={!dirty || saving || !!conflict}
          onClick={onSave}
        >
          {saving ? <Spinner /> : <Save />}
          {saving ? words.saving : words.save}
        </Button>
      </span>
    </div>
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape outside the text leaves Edit; the controls inside stay keyboard reachable
    <div
      ref={root}
      data-testid={ids.root}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      onKeyDown={onRootKeyDown}
    >
      {compact ? actions : actionsSlot ? createPortal(actions, actionsSlot) : null}

      {notice}

      {newer !== null ? (
        <div
          role="status"
          className={cn(
            "flex min-h-8 shrink-0 items-center gap-2 border-b py-1.5 text-xs",
            compact ? "px-4" : "px-6",
            WARNING,
          )}
        >
          <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
          {words.newerStrip(newer)}
        </div>
      ) : null}

      {problem?.kind === "secret" ? (
        <SecretStrip
          secrets={adapter.secrets}
          lines={problem.lines}
          samples={problem.samples}
          acknowledgeable={problem.acknowledgeable}
          showSamples={adapter.showSamples === true}
          compact={compact}
          words={words}
          testId={ids.secret}
          saveAnywayTestId={ids.saveAnyway}
          saving={saving}
          onGoToLine={view ? (line) => goToLine(view, line) : undefined}
          onSaveAnyway={() => void persist(baseVersion, true)}
        />
      ) : null}

      {problem?.kind === "blocking" ? (
        <div
          role="alert"
          data-testid={ids.saveError}
          className={cn(
            "flex shrink-0 flex-wrap items-center gap-3 border-b py-3 text-sm",
            compact ? "px-4" : "px-6",
            BLOCKING,
          )}
        >
          <TriangleAlert aria-hidden className="size-4 shrink-0" />
          <p className="min-w-0 flex-1">
            {problem.text}
            {move && " Your draft is here. Check access and space in Topics, or shorten the main file."}
          </p>
          {problem.retry ? (
            <Button
              variant="outline"
              size="sm"
              className="max-lg:h-11"
              onClick={() => void persist(baseVersion)}
            >
              <RotateCcw /> Try again
            </Button>
          ) : null}
        </div>
      ) : null}

      {conflict ? (
        <ConflictView
          theirs={conflict}
          mine={content}
          compact={compact}
          words={words}
          testId={ids.conflict}
          headingRef={conflictHeading}
          saving={saving}
          onKeepMine={keepMine}
          onUseTheirs={useTheirs}
        />
      ) : null}

      <div
        className={cn(
          "mx-auto flex min-h-0 w-full max-w-[760px] flex-1 flex-col",
          compact ? "px-4 py-4" : "px-6 py-6",
          conflict && "hidden",
        )}
      >
        <div
          ref={host}
          className={cn(
            "min-h-0 flex-1 overflow-hidden rounded-lg border bg-background focus-within:ring-[3px] focus-within:ring-ring/40",
            language === "plain" ? "font-mono text-[13px] leading-5" : "font-sans",
          )}
        />
        <div className="mt-2 flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground text-xs">
          <span>
            {words.languageName ?? LANGUAGE_NAMES[language]} · {isApple() ? "⌘S" : "Ctrl+S"} to save
          </span>
          <span
            data-testid={ids.size}
            role="group"
            aria-label={words.sizeLabel}
            className={cn("tabular-nums", words.nearFull(bytes) && "text-red-700 dark:text-red-400")}
          >
            {words.size(bytes)}
          </span>
          {words.sizeNotice && (
            <span className="basis-full font-medium text-foreground empty:hidden" aria-live="polite">
              {move && <>{move.movedBytes.toLocaleString("en-US")} bytes · </>}
              {words.sizeNotice(bytes)}
            </span>
          )}
          {move && (
            <PreviewButton
              preview={move}
              open={!!draft?.movePreview}
              setOpen={(open) => drafts.getState().setPreview(key, open)}
            />
          )}
        </div>
      </div>

      {adapter.drafts ? null : (
        <DiscardQuestion
          open={!!pending}
          name={name}
          words={words}
          testId={ids.discard}
          onKeep={() => drafts.getState().answer(false)}
          onDiscard={() => drafts.getState().answer(true)}
        />
      )}
    </div>
  );
}

/**
 * A found secret (D-26): `refuse` roots (memory) show the red strip and never Save anyway, even when the error says
 * the finding could be acknowledged; `warn` roots show the amber strip with Save anyway. Masked samples only where the
 * root asks for them and refuses (memory); warning roots show lines only.
 */
export function SecretStrip({
  secrets,
  lines,
  samples,
  acknowledgeable,
  showSamples,
  compact,
  words,
  testId,
  saveAnywayTestId,
  saving,
  onGoToLine,
  onSaveAnyway,
}: {
  secrets: TextSecretMode;
  lines: readonly number[];
  samples: readonly string[];
  acknowledgeable: boolean;
  showSamples: boolean;
  compact: boolean;
  words: TextEditorWords;
  testId: string;
  saveAnywayTestId: string;
  saving: boolean;
  onGoToLine?: ((line: number) => void) | undefined;
  onSaveAnyway: () => void;
}) {
  const refuse = secrets === "refuse";
  const shown = refuse && showSamples ? samples : [];
  const first = lines[0];
  return (
    <div
      role="alert"
      data-testid={testId}
      className={cn(
        "flex shrink-0 flex-wrap items-start gap-x-3 gap-y-2 border-b py-3 text-sm",
        compact ? "px-4" : "px-6",
        refuse ? BLOCKING : WARNING,
      )}
    >
      <KeyRound aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className={cn("grid min-w-0 flex-1 gap-1", compact && "basis-[calc(100%-1.75rem)]")}>
        <p className="font-semibold">{secretHeadline(lines)}</p>
        <p className="text-xs">
          {shown.length > 0 ? (
            <>
              <span className="font-mono">{shown.join(", ")}</span>
              <span aria-hidden> · </span>
            </>
          ) : null}
          {refuse ? words.refuseBody : words.warnBody}
        </p>
      </div>
      {first !== undefined && onGoToLine ? (
        <Button
          variant="outline"
          size="sm"
          className={cn("max-lg:h-11", compact && "ml-7")}
          onClick={() => onGoToLine(first)}
        >
          Go to line {first}
        </Button>
      ) : null}
      {!refuse && acknowledgeable ? (
        <Button
          variant="outline"
          size="sm"
          className={cn("max-lg:h-11", compact && first === undefined && "ml-7")}
          data-testid={saveAnywayTestId}
          disabled={saving}
          onClick={onSaveAnyway}
        >
          {saving ? <Spinner /> : null}
          {saving ? words.saving : words.saveAnyway}
        </Button>
      ) : null}
    </div>
  );
}

/** The version conflict (D-27): the current text against the draft, then Keep mine or Use theirs. */
export function ConflictView({
  theirs,
  mine,
  compact,
  words,
  testId,
  headingRef,
  saving,
  onKeepMine,
  onUseTheirs,
}: {
  theirs: TextReadResult;
  mine: string;
  compact: boolean;
  words: TextEditorWords;
  testId: string;
  headingRef: React.Ref<HTMLHeadingElement>;
  saving: boolean;
  onKeepMine: () => void;
  onUseTheirs: () => void;
}) {
  const titleId = `${testId}-title`;
  return (
    <section data-testid={testId} aria-labelledby={titleId} className="flex min-h-0 flex-1 flex-col">
      <div
        role="alert"
        className={cn(
          "flex shrink-0 items-start gap-2 border-b py-3 text-sm",
          compact ? "px-4" : "px-6",
          WARNING,
        )}
      >
        <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
        <p>{words.conflictStrip(theirs)}</p>
      </div>
      <h2
        id={titleId}
        ref={headingRef}
        tabIndex={-1}
        className={cn(
          "shrink-0 rounded-sm font-semibold text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40",
          compact ? "px-4 pt-4 pb-2" : "px-6 pt-4 pb-2",
        )}
      >
        {words.conflictHeading}
      </h2>
      <MemoryDiff
        className={cn("min-h-0 flex-1 border-y", compact ? "mx-0" : "mx-6 rounded-lg border-x")}
        label={words.diffLabel(theirs)}
        before={{ label: words.diffBefore(theirs), doc: theirs.text }}
        after={{ label: words.diffAfter, doc: mine }}
      />
      <div
        className={cn(
          "grid shrink-0 gap-3",
          compact ? "px-4 py-4" : "grid-cols-[auto_1fr] items-center gap-x-3 px-6 py-4",
        )}
      >
        <Button className={cn(compact ? "h-11 w-full" : "")} disabled={saving} onClick={onKeepMine}>
          {saving ? <Spinner /> : null}
          Keep mine
        </Button>
        <p className={cn("text-muted-foreground text-xs", compact && "-mt-1 mb-1")}>
          {words.keepMineHint(theirs)}
        </p>
        <Button
          variant="outline"
          className={cn(compact ? "h-11 w-full" : "")}
          disabled={saving}
          onClick={onUseTheirs}
        >
          Use theirs
        </Button>
        <p className={cn("text-muted-foreground text-xs", compact && "-mt-1")}>
          {words.useTheirsHint(theirs)}
        </p>
      </div>
    </section>
  );
}

/** Leaving Edit with changes on a non-memory root (UI-SPEC § 4.4); memory's shell asks its own question. */
export function DiscardQuestion({
  open,
  name,
  words,
  testId,
  onKeep,
  onDiscard,
}: {
  open: boolean;
  name: string;
  words: TextEditorWords;
  testId: string;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  const keepRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onKeep()}>
      <DialogContent data-testid={testId} initialFocus={keepRef}>
        <DialogHeader>
          <DialogTitle>{words.discardTitle(name)}</DialogTitle>
          <DialogDescription>{words.discardBody}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button ref={keepRef} variant="outline" className="max-lg:h-11" onClick={onKeep}>
            {words.keepEditing}
          </Button>
          <Button variant="destructive" className="max-lg:h-11" onClick={onDiscard}>
            {words.discard}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
