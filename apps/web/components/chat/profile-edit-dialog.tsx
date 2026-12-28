"use client";

import {
  type AgentCardProfileView,
  PROFILE_FILE_NAME,
  type ProfileSaveResponse,
  renderProfileMarkdown,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw, TriangleAlert } from "lucide-react";
import dynamic from "next/dynamic";
import { type ComponentProps, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  ConflictView as ConflictViewComponent,
  TextFileEditorProps,
} from "@/components/editor/text-file-editor";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsDesktop } from "@/hooks/use-media-query";
import { secretHeadline } from "@/lib/memory-edit";
import { useMemoryScopes } from "@/lib/memory-queries";
import { personalScopeIdOf, profileEditKeys } from "@/lib/onboarding-queries";
import {
  fileDrafts,
  profileCardAdapter,
  saveDraft,
  type TextProblem,
  type TextReadResult,
  type TextWriteResult,
  wordsOf,
} from "@/lib/text-file-adapter";

/** The editor and the conflict view bring CodeMirror: loaded only when the dialog opens (like every editor host). */
let editorModule: Promise<typeof import("@/components/editor/text-file-editor")> | null = null;
const loadEditor = () => {
  // One request for both; a failed chunk load is tried again on the next opening.
  editorModule ??= import("@/components/editor/text-file-editor").catch((err: unknown) => {
    editorModule = null;
    throw err;
  });
  return editorModule;
};
const TextFileEditor = dynamic<TextFileEditorProps<ProfileSaveResponse>>(
  () => loadEditor().then((m) => m.TextFileEditor),
  { ssr: false, loading: () => <EditorSkeleton /> },
);
const ConflictView = dynamic<ComponentProps<typeof ConflictViewComponent>>(
  () => loadEditor().then((m) => m.ConflictView),
  { ssr: false, loading: () => <EditorSkeleton /> },
);

function EditorSkeleton() {
  return <Skeleton className="min-h-64 flex-1 rounded-lg" />;
}

/** What the card hears after a save: the route's answer and the name field as the person left it (trimmed). */
export interface ProfileEditSaved {
  result: ProfileSaveResponse;
  name: string;
}

type Stage =
  /** The current PROFILE.md against the card (a stale card's Edit, UI-SPEC § 2.3). */
  | { kind: "conflict" }
  /** The editor on `text` at `version`; `round` remounts it on a new base (Use theirs). */
  | { kind: "edit"; text: string; version: number; round: number };

/** The words of a failed Keep mine outside the editor (its strips live in the editor). */
function problemText(problem: TextProblem, refuseBody: string): string {
  if (problem.kind === "secret") return `${secretHeadline(problem.lines)} ${refuseBody}`;
  if (problem.kind === "blocking") return problem.text;
  return "Your profile changed again. Choose what to keep.";
}

/**
 * 07.26 (D-06, D-07, UI-SPEC § 2.4): the profile card's Edit. The 07.25 `TextFileEditor` on the card's sections as
 * Markdown, saved through `profileCardAdapter` (secrets refused, `MEMORY_LIMITS.profileBytes`, Save profile), with the
 * "Name for me" field above it. A stale card opens straight in the conflict view (the current profile against the
 * card): Keep mine saves the card over the current version, Use theirs opens the editor on the current text. A
 * conflict while editing uses the editor's own flow. A successful save calls `onSaved`; the card applies the rename and the toast, so this dialog
 * never calls the agent route itself. Closing with unsaved changes asks the editor's discard question.
 */
export function ProfileEditDialog({
  open,
  onOpenChange,
  approvalId,
  agent,
  view,
  startInConflict = false,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The `memory.profile` request the card mirrors (`card.approval.id`). */
  approvalId: string;
  agent: { id: string; name: string };
  view: AgentCardProfileView;
  startInConflict?: boolean;
  onSaved: (saved: ProfileEditSaved) => void;
}) {
  const qc = useQueryClient();
  const desktop = useIsDesktop();
  const nameId = useId();
  const styleOnly = view.origin === "memory_review";
  const cardText = useMemo(() => renderProfileMarkdown(view.sections), [view.sections]);
  const scopes = useMemoryScopes();
  const scopeId = personalScopeIdOf(scopes.data?.scopes, agent.id);
  const adapter = useMemo(
    () =>
      profileCardAdapter({
        approvalId,
        scopeId,
        cardText,
        cardBaseVersion: view.baseVersion,
        styleOnly,
        agentName: agent.name,
        queryClient: qc,
        refuseInvisible: view.tainted,
      }),
    [approvalId, scopeId, cardText, view.baseVersion, styleOnly, agent.name, qc, view.tainted],
  );
  const words = wordsOf(adapter);

  const initialStage = (): Stage =>
    startInConflict && !styleOnly
      ? { kind: "conflict" }
      : { kind: "edit", text: cardText, version: view.baseVersion ?? 0, round: 0 };
  const initialName = view.agentName ?? agent.name;
  const [stage, setStage] = useState<Stage>(initialStage);
  const [name, setName] = useState(initialName);
  const [keeping, setKeeping] = useState(false);
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  // Every opening starts over from the card (a surviving draft of this card still wins inside the editor).
  const [shown, setShown] = useState(open);
  if (open !== shown) {
    setShown(open);
    if (open) {
      setStage(initialStage());
      setName(initialName);
    }
  }

  const current = useQuery({
    queryKey: profileEditKeys.current(approvalId),
    queryFn: () => adapter.read(),
    enabled: open && stage.kind === "conflict" && (scopes.isSuccess || scopes.isError),
    staleTime: 0,
    retry: false,
  });

  /** Use theirs (from the stale view or the editor's own conflict) leaves the dialog open on the current text. */
  const stay = useRef(false);
  const editTheirs = (theirs: TextReadResult) => {
    fileDrafts.getState().clear();
    setStage((s) => ({
      kind: "edit",
      text: theirs.text,
      version: Number(theirs.version) || 0,
      round: s.kind === "edit" ? s.round + 1 : 1,
    }));
  };

  const finish = (result: TextWriteResult<ProfileSaveResponse>) => {
    if (!result.value) return;
    onSaved({ result: result.value, name: styleOnly ? "" : name.trim() });
  };

  const keepMine = async (theirs: TextReadResult) => {
    setKeeping(true);
    const outcome = await saveDraft(
      adapter,
      { text: cardText, baseVersion: theirs.version },
      PROFILE_FILE_NAME,
    );
    setKeeping(false);
    if (outcome.ok) {
      finish(outcome.result);
      return;
    }
    if (outcome.problem.kind === "conflict") {
      qc.setQueryData(profileEditKeys.current(approvalId), outcome.problem.theirs);
    }
    toast.error(problemText(outcome.problem, words.refuseBody));
  };

  /** Closing: in the editor, a dirty draft of this card asks first; elsewhere it just closes. */
  const requestClose = () => {
    const draft = fileDrafts.getState().draft;
    if (stage.kind === "edit" && draft?.key === adapter.key) {
      fileDrafts.getState().guard(() => onOpenChange(false));
      return;
    }
    onOpenChange(false);
  };

  const onEditorLeave = () => {
    if (stay.current) {
      stay.current = false;
      return;
    }
    onOpenChange(false);
  };

  const conflictHeading = useRef<HTMLHeadingElement>(null);

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
      <DialogContent
        data-testid="profile-edit-dialog"
        className="gap-4 sm:h-[min(88dvh,46rem)] sm:max-w-3xl max-md:inset-0 max-md:h-dvh max-md:max-h-dvh max-md:rounded-none"
      >
        <DialogHeader>
          <DialogTitle>{styleOnly ? "Edit writing style" : "Edit your profile"}</DialogTitle>
          <DialogDescription className="text-[13px]">
            {styleOnly ? (
              <>
                From your own sent messages. Keep the heading and edit the text below it. Only this section of
                your private profile will change.
              </>
            ) : (
              <>Only you and {agent.name} see it. It's saved in your private memory as PROFILE.md.</>
            )}
          </DialogDescription>
        </DialogHeader>
        {/* The body reaches the dialog's edges (its padding moves inside), so the full-width editor or conflict area
            below bleeds inside the body's scroll box instead of being cut by it on both sides. */}
        <DialogBody className="-mx-5 flex flex-col gap-4 px-5 sm:-mx-6 sm:px-6">
          {view.tainted ? (
            <p
              role="note"
              data-testid="profile-edit-outside"
              className="flex min-w-0 items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 text-xs leading-4 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
            >
              <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {agent.name} wrote this after reading outside content. Check every line before you save.
              </span>
            </p>
          ) : null}
          {!styleOnly && (
            <FormField id={nameId} label="Name for me" hint="Leave it as it is to keep the name.">
              <Input
                id={nameId}
                data-testid="profile-edit-name"
                value={name}
                maxLength={40}
                autoComplete="off"
                className="text-base max-lg:h-11 lg:text-sm"
                aria-describedby={describedBy(nameId, undefined, "hint")}
                onChange={(e) => setName(e.target.value)}
              />
            </FormField>
          )}
          <div className="-mx-5 flex min-h-[18rem] flex-1 flex-col border-y sm:-mx-6">
            {stage.kind === "conflict" ? (
              current.data ? (
                <ConflictView
                  theirs={current.data}
                  mine={cardText}
                  compact={!desktop}
                  words={words}
                  testId="profile-edit-conflict"
                  headingRef={conflictHeading}
                  saving={keeping}
                  onKeepMine={() => {
                    if (current.data) void keepMine(current.data);
                  }}
                  onUseTheirs={() => {
                    if (current.data) editTheirs(current.data);
                  }}
                />
              ) : current.isError ? (
                <div role="alert" className="flex flex-wrap items-center gap-3 px-5 py-4 text-sm sm:px-6">
                  <p className="min-w-0 flex-1">Couldn't load your current profile. Try again.</p>
                  <Button
                    variant="outline"
                    size="sm"
                    className="max-lg:h-11"
                    onClick={() => void current.refetch()}
                  >
                    <RotateCcw /> Try again
                  </Button>
                </div>
              ) : (
                <div className="flex flex-1 flex-col p-5 sm:p-6">
                  <EditorSkeleton />
                </div>
              )
            ) : (
              <TextFileEditor
                key={`${adapter.key}:${stage.round}`}
                adapter={adapter}
                name={PROFILE_FILE_NAME}
                text={stage.text}
                version={stage.version}
                compact={!desktop}
                actionsSlot={desktop ? actionsSlot : null}
                escapeLeaves={false}
                onSaved={finish}
                onLeave={onEditorLeave}
                onUseTheirs={(theirs) => {
                  // The editor leaves right after Use theirs: this dialog stays, on the current text.
                  stay.current = true;
                  editTheirs(theirs);
                }}
              />
            )}
          </div>
        </DialogBody>
        {/* The editor's Cancel and Save profile sit here from 768 (the footer stays put while the body scrolls). */}
        <div ref={setActionsSlot} className="flex shrink-0 items-center justify-end empty:hidden" />
      </DialogContent>
    </Dialog>
  );
}
