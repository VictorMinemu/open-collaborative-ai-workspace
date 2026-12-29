"use client";

import {
  STEER_FILES_NOTE,
  WORK_PROMPT_MAX_ATTACHMENTS,
  type WorkPrompt,
  type WorkSession,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, CornerDownRight, FileText, ListPlus, Paperclip, Plus, X } from "lucide-react";
import {
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  AttachmentTray,
  type QueueItem,
  useAttachmentQueue,
} from "@/components/chat/attachments/attachment-tray";
import { DictationBar, DictationButton } from "@/components/dictation/dictation-controls";
import { useFolderStatus } from "@/components/local-folders/folder-status-provider";
import { Button, buttonVariants } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { ApiRequestError, errorMessage, isApiError } from "@/lib/api";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { handOverFirstPrompt, restoreDraft, takeFirstPromptDraft } from "@/lib/first-prompt-draft";
import { workChoices } from "@/lib/growth-input";
import { useMe } from "@/lib/queries";
import { useSessionSkills } from "@/lib/skill-surface-queries";
import { useDictation } from "@/lib/use-dictation";
import { useGrowthInput } from "@/lib/use-growth-input";
import { cn } from "@/lib/utils";
import { draftScopeKey, useSessionDraft } from "@/lib/work-composer-drafts";
import { holdPrompt } from "@/lib/work-outbox";
import { canSubmitSessionText } from "@/lib/work-session-rights";
import {
  type ActiveTurn,
  preparePrompt,
  useQueuePrompt,
  useSessionCommand,
  useSessionControls,
  wzKeys,
} from "@/lib/workzone-queries";
import { useSheetSurface } from "./control-surface";
import { composerActions, suggestionKey, useFileMentions } from "./file-mentions";
import { WorkGrowthFeedback } from "./growth-feedback";
import { HeldPrompts } from "./held-prompts";
import { attachmentGate, SLASH_REASON, TOO_MANY_REASON } from "./image-gate";
import { RUNTIMES } from "./meta";
import { ModelPicker, nextAgent } from "./model-picker";
import { PermissionMenu } from "./permission-menu";
import { queueTarget } from "./prompt-state";
import { ReasoningMenu } from "./reasoning-menu";
import {
  composerQueueHint,
  composerShortcut,
  composerSteer,
  isSteerKey,
  QUEUE_NOT_ALLOWED,
  STEER_TOOLTIP,
  steerShortcutLabel,
} from "./steer";

/** Thin divider between the composer chips (ref-1). */
const ChipDivider = () => <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />;

/** A control of the phone's options sheet with its name. */
const OptionRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-h-12 min-w-0 items-center justify-between gap-3 pl-3">
    <span className="shrink-0 text-[14px]">{label}</span>
    <span className="flex min-w-0 justify-end">{children}</span>
  </div>
);

/**
 * ADR-0045: the paperclip takes any file. Images the model reads go to it inline; every other file is copied into the
 * session's working tree (`OCW-Uploads/`) before the turn, and the runtime is told where.
 */
const ATTACH_HINT = `Attach files · up to ${WORK_PROMPT_MAX_ATTACHMENTS}`;
/** The paperclip's look, shared with the microphone beside it (44 px below 1024 through the inset). */
const PAPERCLIP_CLASSES =
  "relative rounded-full text-muted-foreground hover:text-foreground disabled:opacity-45 max-lg:after:absolute max-lg:after:-inset-1";
/** How many files the tray holds at once: what one prompt may carry. */
const TRAY_MAX = WORK_PROMPT_MAX_ATTACHMENTS;

/** The attachment a refusal of the API names (`details.attachmentId`), so its chip says why. */
function refusedAttachment(err: unknown): string | null {
  if (!(err instanceof ApiRequestError)) return null;
  const id = (err.details as { attachmentId?: unknown } | null | undefined)?.attachmentId;
  return typeof id === "string" ? id : null;
}

/** What the session pane can hand the composer (a drop on it, 06.1). */
export interface ComposerApi {
  addFiles(files: File[]): void;
}

/**
 * What a change of the viewer's rights leaves in the composer. The unsent text is the person's own words, kept only in
 * their browser: losing the right to write stops the send, never the text, which is there again when the right is. A
 * confirmed loss ends the pending send (`text`), so the same words go out later as a new message. An archived session
 * takes nothing more.
 */
export function composerRetention(
  text: string,
  archived: boolean,
  checking: boolean,
  canPrompt: boolean,
  canConfigure: boolean,
): "all" | "text" | "nothing" {
  if (archived) return "nothing";
  return checking || canPrompt || (canConfigure && text.trimStart().startsWith("/")) ? "all" : "text";
}

/** The files of a paste: clipboard file items (an OS screenshot is an `image/png` item), else `files`. */
function pastedFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((i) => i.kind === "file")
    .map((i) => i.getAsFile())
    .filter((f): f is File => f !== null);
  return fromItems.length > 0 ? fromItems : Array.from(data.files ?? []);
}

/**
 * Adds prompts to the session's SHARED queue; they run one at a time on the host device. Files (06.1 D-06, ADR-0045):
 * a paste (Ctrl/Cmd+V), a drop on the session pane or the paperclip put them in the tray above the text, where they
 * upload at once through the Phase 4 pipeline into the session's conversation; Send waits until every upload is ready
 * and posts their ids with the prompt.
 */
export function Composer({
  session,
  queued,
  queuePosition,
  checkingRights = false,
  interrupted = false,
  canConfigure = false,
  canPrompt = false,
  attachRefusal = null,
  canSteer = false,
  canReplace = false,
  canQueue = false,
  target,
  apiRef,
  above,
  below,
  compact = false,
  stop,
  steerableFirst = null,
  onSteerFirst,
  onTyping,
}: {
  /** Receives `addFiles` for drops on the session pane. */
  apiRef?: RefObject<ComposerApi | null>;
  session: WorkSession;
  queued: number;
  queuePosition?: number;
  checkingRights?: boolean;
  /** Only the connection failed. The rights are the last confirmed ones and a sent message waits in the outbox. */
  interrupted?: boolean;
  /** The viewer may change the session's settings (`work_session.configure`). */
  canConfigure?: boolean;
  /** The viewer may prompt the session (`work_session.prompt`): attaching files needs it too. */
  canPrompt?: boolean;
  /** Why this viewer attaches nothing here (`sessionAttachRefusal`); null when they may. */
  attachRefusal?: string | null;
  canSteer?: boolean;
  canReplace?: boolean;
  canQueue?: boolean;
  target?: ActiveTurn;
  /** Attached on top of the card (ref-4 agent bar). */
  above?: ReactNode;
  /** Attached under the card (ref-4 footer strip). */
  below?: ReactNode;
  /**
   * A phone's composer: one row (options, the text, the microphone, Send), so the conversation keeps the screen. The
   * model, effort, permissions, files and `below` are in the sheet the + opens.
   */
  compact?: boolean;
  /** With `compact`: Stop, shown in Send's place while a turn runs and there is nothing to send. */
  stop?: ReactNode;
  /** 07.13.1.1.6 (D-01): the first queued prompt that may be steered (`firstSteerable`), for the empty-composer key. */
  steerableFirst?: WorkPrompt | null;
  /** 07.13.1.1.6 (D-01): steers `steerableFirst` (⌘/Ctrl+Shift+Enter in an empty composer). */
  onSteerFirst?: () => void;
  onTyping?: (typing: boolean) => void;
}) {
  const qc = useQueryClient();
  const queue = useQueuePrompt(session.id);
  const command = useSessionCommand(session.id);
  const pending = useRef<ReturnType<typeof preparePrompt> | undefined>(undefined);
  const submitting = useRef(false);
  const controls = useSessionControls(session.id);
  const phone = useSheetSurface();
  const me = useMe({ enabled: false }).data;
  const ref = useRef<HTMLTextAreaElement>(null);
  // The unsent text of this session, kept per person, organization and session in this browser only, so switching
  // sessions (the view remounts per session) and reloading give it back. A send clears it with the box.
  const draftScope = draftScopeKey(me);
  const [text, updateText] = useSessionDraft(draftScope, session.id, ref);
  // A restored draft, dictation or a file mention can produce the very same text as the prior edit.
  const draftRevision = useRef(0);
  function setText(value: string) {
    draftRevision.current++;
    updateText(value);
  }
  const skills = useSessionSkills(session.id);
  const viewer = me?.user.id;
  const growth = useGrowthInput(
    `${session.id}:${viewer ?? ""}`,
    workChoices(viewer && skills.isSuccess && !skills.isPlaceholderData ? skills.data : undefined),
  );
  const exclude = growth.exclude;
  const busy = session.status === "running" || session.status === "waiting_approval";
  const willQueue =
    busy || session.status === "provisioning" || session.status === "host_offline" || queued > 0;
  const archived = session.status === "archived";
  useLayoutEffect(() => {
    const kept = composerRetention(text, archived, checkingRights, canPrompt, canConfigure);
    if (kept === "all") return;
    pending.current = undefined;
    if (text && kept === "nothing") {
      draftRevision.current++;
      updateText("");
    }
  }, [text, archived, checkingRights, canPrompt, canConfigure, updateText]);
  const snapshot = useFolderStatus().bySession.get(session.id) ?? session.folderStatus;
  const folder = session.id === session.projectId || !!snapshot;
  const filesConfig = useAttachmentsConfig();
  const mentions = useFileMentions(
    session,
    canPrompt && !interrupted && !archived && !folder,
    ref,
    setText,
    exclude,
  );
  const inputCurrent = () => interrupted || mentions.current();
  const actions = composerActions({
    session,
    text,
    canPrompt,
    canConfigure,
    canQueue,
    canSteer,
    canReplace,
    current: inputCurrent(),
    leftProject: mentions.leftProject,
    waiting: willQueue,
    canUpload: filesConfig.data?.enabled === true && attachRefusal === null,
    folder,
    folderActive: snapshot?.phase === "executing",
  });
  const composing = useRef(false);
  const hasReferences = mentions.files.length > 0;
  const [checking, setChecking] = useState(false);
  useLayoutEffect(() => {
    const previous = pending.current?.hostFileRefs;
    if (
      previous &&
      (previous.handles.length !== mentions.files.length ||
        previous.handles.some((handle, index) => mentions.files[index]?.handle !== handle))
    )
      pending.current = undefined;
  }, [mentions.files]);
  // 07.13.1.1.5 D-06: the microphone beside the paperclip; the transcript lands at the caret and is never sent. While
  // it records or transcribes, its capture-phase listener swallows every Enter combo, so neither Enter (Queue) nor
  // ⌘/Ctrl+Shift+Enter (Steer) reaches `onKeyDown` below (review WR-07).
  const dictation = useDictation({
    textareaRef: ref,
    value: text,
    onValueChange: (next) => {
      if (!actions.dictate || !inputCurrent()) return;
      mentions.dismiss();
      exclude();
      setText(next);
    },
    disabled: !actions.dictate || checking,
  });
  const sending = checking || queue.isPending || command.isPending;
  // Phase 4 rule: storage not configured (or `attachment.upload` refused) hides the paperclip; the API decides again.
  const attachable = actions.attach;
  const canAttach = attachable && !sending && !interrupted;
  // The interruption also hides whether the device is there, so files already in the tray stay in it.
  const keepsFiles = attachable || interrupted;
  const maxBytes = filesConfig.data?.maxBytes;
  const limits = useMemo(
    () => (canAttach && maxBytes ? { maxBytes, maxPerMessage: TRAY_MAX } : null),
    [canAttach, maxBytes],
  );
  // The API refuses the same cases (the device, the deny list, the size, the slash guard); this only says why early.
  const model = nextAgent(session, controls.data).model ?? undefined;
  const filesControl = controls.data?.files;
  /** Refusals the API gave for files already uploaded (by attachment id), until the file is removed or sent. */
  const [serverRefusals, setServerRefusals] = useState<Record<string, string>>({});
  const tray = useAttachmentQueue(session.conversationId, limits, {
    tooManyText: TOO_MANY_REASON,
    // Before any upload: what never changes with the file's place in the tray (an image counts as inline here; its
    // place decides in `refusalOf`).
    precheck: (file, accepted) => {
      if (accepted >= TRAY_MAX) return TOO_MANY_REASON;
      const gate = attachmentGate({
        model,
        files: filesControl,
        file: { contentType: file.type, name: file.name, size: file.size },
      });
      return gate.ok ? null : gate.reason;
    },
  });
  const resetTray = tray.reset;
  const stopDictation = dictation.cancel;
  useLayoutEffect(() => {
    if (!keepsFiles) resetTray();
    if (!actions.dictate) stopDictation();
  }, [keepsFiles, actions.dictate, resetTray, stopDictation]);
  // Re-run on every render: a file is marked refused when the model or the device changes, and an image past the
  // inline cap is decided as a file. The first `WORK_PROMPT_MAX_IMAGES` images the model reads go inline.
  const refusals = new Map<string, string | null>();
  let inlineBefore = 0;
  for (const item of tray.items) {
    if (item.status === "error") continue;
    const fromServer = item.attachment ? serverRefusals[item.attachment.id] : undefined;
    const gate = attachmentGate({
      model,
      files: filesControl,
      inlineBefore,
      file: { contentType: item.contentType, name: item.name, size: item.size },
    });
    if (gate.ok && gate.route === "inline") inlineBefore++;
    refusals.set(item.localId, fromServer ?? (gate.ok ? null : gate.reason));
  }
  const refusalOf = (item: QueueItem): string | null => refusals.get(item.localId) ?? null;
  const refused = tray.items.some((i) => i.status !== "error" && refusalOf(i) !== null);
  const fileInput = useRef<HTMLInputElement>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const uploading = tray.busy || tray.blocked || refused;
  // D-13 / P-06: a `/command` goes to the session controls and never carries files.
  const slashWithFiles = text.trimStart().startsWith("/") && (tray.items.length > 0 || hasReferences);
  const heldCommand = interrupted && text.trimStart().startsWith("/");
  const canSubmit =
    canSubmitSessionText(canPrompt, text) &&
    !heldCommand &&
    !archived &&
    !sending &&
    !uploading &&
    !slashWithFiles &&
    !mentions.checking &&
    dictation.phase === "idle" &&
    (!tray.items.length || keepsFiles);
  const canEnqueue = actions.send;
  // The tray's chips clamp their reason; the hint under the card says it in full (390 included).
  const connectionFailed = (err: unknown) =>
    isApiError(err, 0) ||
    qc.getQueryData<{ interrupted?: true }>(wzKeys.session(session.id))?.interrupted === true;
  const firstRefusal = tray.items
    .map((i) => ({ name: i.name, reason: i.status === "error" ? i.error : refusalOf(i) }))
    .find((r) => r.reason);
  const trayProblem = firstRefusal ? `${firstRefusal.name}: ${firstRefusal.reason}` : null;
  const sendBlockedReason = slashWithFiles
    ? SLASH_REASON
    : heldCommand
      ? "Commands need the connection"
      : tray.busy
        ? "Waiting for the files to upload"
        : tray.blocked || refused
          ? "Remove the files that can't be sent"
          : !canPrompt && !text.trimStart().startsWith("/")
            ? "You can’t send a prompt in this session."
            : undefined;
  // A `/command` never joins the queue (D-13): the button says Queue only for a prompt that will wait.
  const queueLabel = willQueue && !text.trimStart().startsWith("/");
  // 07.13.1.1.4 (D-08): while a turn runs on a device that steers, Steer sits beside Queue (Queue stays Enter's action).
  const targeted = canPrompt && busy && !!target && !!session.queueRevision;
  const steerMode = composerSteer({
    session,
    canPrompt: targeted && actions.steer,
    text,
    trayCount: tray.items.length + mentions.files.length,
  });
  const showReplace =
    targeted &&
    actions.replace &&
    !!text.trim() &&
    !tray.items.length &&
    !hasReferences &&
    !text.trimStart().startsWith("/");
  const steerShortcut = steerShortcutLabel();

  // 07.22 (D-10, UI-SPEC R2): a first prompt whose files did not reach the new session comes back here once — the text
  // in the editor, the files in the tray (which uploads them as usual). It waits for the attachment settings and the
  // controls so the files are screened by the same rules as any other. The restore runs a tick later and an effect
  // cleaned up before it (an unmount, React's dev double effect, whose tray reset would drop the files) hands the
  // draft back, so it is applied exactly once and never lost.
  const draftReady = !filesConfig.isPending && !controls.isPending && actions.editable;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per session, when its settings have loaded
  useEffect(() => {
    if (!draftReady) return;
    const draft = takeFirstPromptDraft(session.id);
    if (!draft) return;
    let applied = false;
    const timer = setTimeout(() => {
      applied = true;
      exclude();
      restoreDraft(draft, {
        setText,
        queueFiles: (files) => {
          if (canAttach) tray.add(files);
        },
        toast: (message, reason) => toast.warning(message, reason ? { description: reason } : undefined),
      });
    }, 0);
    return () => {
      clearTimeout(timer);
      if (!applied) handOverFirstPrompt({ sessionId: session.id, ...draft });
    };
  }, [session.id, draftReady]);

  // Before paint, so a restored multi-line draft opens at its height instead of growing after the first frame.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  });

  async function submit(e?: FormEvent, control?: "steer" | "interrupt") {
    e?.preventDefault();
    const body = text.trim();
    if (!canSubmit || (!control && !canEnqueue) || submitting.current || !inputCurrent() || composing.current)
      return;
    if (
      control &&
      (!target || !session.queueRevision || (control === "steer" ? steerMode !== "ready" : !showReplace))
    )
      return;
    if (control && hasReferences) return;
    const submitted = draftRevision.current;
    function clearSubmittedDraft() {
      if (draftRevision.current !== submitted || mentions.draft.read() !== mentions.files) return;
      mentions.draft.clear();
      mentions.dismiss();
      growth.reset();
      setText("");
    }
    function hold(intent: ReturnType<typeof preparePrompt>) {
      if (!draftScope) return false;
      holdPrompt(draftScope, session.id, intent);
      pending.current = undefined;
      clearSubmittedDraft();
      for (const item of tray.items) tray.remove(item.localId);
      return true;
    }
    onTyping?.(false);
    submitting.current = true;
    try {
      // D-13: a leading `/command` goes to the session controls on the server, never to the queue raw.
      if (body.startsWith("/")) {
        const result = await command.mutateAsync(body);
        clearSubmittedDraft();
        if (result.kind === "refused") toast.warning(result.notice);
        else toast.success(result.notice);
        return;
      }
      if (hasReferences) setChecking(true);
      const references = hasReferences ? await mentions.submit() : undefined;
      if (
        references &&
        (draftRevision.current !== submitted ||
          mentions.draft.read() !== mentions.files ||
          ref.current?.value.trim() !== body)
      )
        return;
      const intent = preparePrompt(
        control
          ? {
              body,
              requestedMode: control,
              ...target,
              expectedQueueRevision: session.queueRevision,
              learningInput: { kind: "excluded" },
            }
          : {
              body,
              ...(queueLabel ? { requestedMode: "queue" as const } : {}),
              ...(tray.readyIds.length ? { attachmentIds: tray.readyIds } : {}),
              ...(references ? { hostFileRefs: references } : {}),
              learningInput: growth.work(hasReferences || tray.readyIds.length > 0),
            },
        pending.current,
      );
      pending.current = intent;
      if (interrupted && hold(intent)) return;
      await queue.mutateAsync(intent);
      pending.current = undefined;
      clearSubmittedDraft();
      // A late first-prompt handoff may already have added files for the next draft.
      for (const item of tray.items) tray.remove(item.localId);
      setServerRefusals({});
    } catch (err) {
      const intent = pending.current;
      // The connection failed under the send. A message can wait; a steer or a replacement belongs to its turn, and a
      // file reference to its checkout.
      if (intent && !control && !intent.hostFileRefs && connectionFailed(err) && hold(intent)) return;
      // A received refusal ends this intent. A lost response keeps the original key and target.
      if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500)
        pending.current = undefined;
      const attachmentId = refusedAttachment(err);
      const reason = errorMessage(err);
      if (attachmentId) {
        setServerRefusals((prev) => ({ ...prev, [attachmentId]: reason.replace(/^[^:]*: /, "") }));
      }
      toast.error(reason);
    } finally {
      setChecking(false);
      submitting.current = false;
    }
  }

  function addFiles(files: File[]) {
    if (!canAttach || !mentions.current() || files.length === 0) return;
    exclude();
    tray.add(files);
    ref.current?.focus({ preventScroll: true });
  }
  if (apiRef) apiRef.current = { addFiles };

  /** Pasted files (a screenshot) join the tray; the text of the paste still goes into the prompt. */
  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = pastedFiles(e.clipboardData);
    if (!canAttach || !mentions.current()) {
      if (files.length || !actions.editable) e.preventDefault();
      if (files.length && attachRefusal && !checkingRights && !interrupted) toast.error(attachRefusal);
      return;
    }
    if (files.length === 0) return;
    const pasted = e.clipboardData.getData("text/plain").trim();
    if (!pasted || files.some((f) => f.name === pasted)) e.preventDefault();
    addFiles(files);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // D-08: ⌘/Ctrl+Shift+Enter steers while Steer is offered; plain Shift+Enter still inserts a newline. Review IN-05:
    // with files in the tray the key says why it did not steer instead of doing nothing.
    // 07.13.1.1.6 (D-01): an empty composer steers the first steerable queued prompt instead.
    if (
      e.defaultPrevented ||
      e.nativeEvent.isComposing ||
      e.nativeEvent.keyCode === 229 ||
      composing.current ||
      dictation.phase !== "idle" ||
      !actions.editable ||
      !inputCurrent()
    )
      return;
    const action = suggestionKey(e.nativeEvent, mentions.options.length, mentions.active);
    if (action?.kind === "leave") {
      mentions.dismiss();
      return;
    }
    if (action || (mentions.status && e.key === "Escape")) {
      e.preventDefault();
      e.stopPropagation();
      if (action?.kind === "move") mentions.setActive(action.index);
      else if (action?.kind === "select") {
        const option = mentions.options[action.index];
        if (option) void mentions.select(option.handle);
      } else mentions.dismiss();
      return;
    }
    if (mentions.busy || (mentions.options.length && e.key === "Enter")) return;
    // The session view derives the count and first granted row from the same ordered snapshot.
    const first =
      queued > 0 &&
      steerableFirst &&
      queueTarget(steerableFirst, session.queueRevision) &&
      onSteerFirst &&
      !steerableFirst.attachments.length &&
      !steerableFirst.hostFileRefs?.files.length &&
      !steerableFirst.authorAgent
        ? steerableFirst
        : null;
    const shortcut = composerShortcut({ mode: steerMode, text, first });
    if (isSteerKey(e.nativeEvent) && !sending && shortcut !== "none") {
      e.preventDefault();
      if (shortcut === "explain") toast.info(STEER_FILES_NOTE);
      else if (shortcut === "steer-first") onSteerFirst?.();
      else void submit(undefined, "steer");
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.repeat && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      void submit();
    }
  }

  const hasText = text.trim().length > 0;
  // Where the prompt runs is in the footer strip (ref-4); the hint line only appears when something is notable.
  const problem = slashWithFiles ? SLASH_REASON : trayProblem;
  const queueRefusal =
    canPrompt && !canQueue && willQueue && !archived && !checkingRights && !interrupted
      ? QUEUE_NOT_ALLOWED
      : null;
  const hint =
    (problem ?? queueRefusal)
      ? (problem ?? queueRefusal)
      : interrupted
        ? heldCommand
          ? "Commands need the connection."
          : "Connection lost. What you send goes out when it is back."
        : session.status === "host_offline"
          ? `${session.deviceName} is offline — prompts wait in the queue`
          : willQueue && (!compact || hasText)
            ? composerQueueHint(steerMode === "ready", queuePosition)
            : null;
  const showPending = session.settings.pending && (phone || compact);

  // D-14: a change accepted while a turn runs waits for the next one; every controller sees it until the device reports.
  const pendingMarker = (
    <span
      data-testid="settings-pending"
      className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-warning/12 px-2 font-medium text-[11.5px] text-amber-800 dark:text-amber-300"
    >
      <span aria-hidden className="size-1.5 rounded-full bg-warning" />
      Applies to the next turn
    </span>
  );

  const nothingToSend =
    !hasText && !tray.items.length && !hasReferences && !sending && dictation.phase === "idle";
  // A phone gives Steer and Interrupt their own row, so they wait there until there is something to send.
  const controlSends = (showReplace || steerMode !== "hidden") && !(compact && nothingToSend);
  const editor = (
    <textarea
      ref={ref}
      readOnly={checking}
      aria-autocomplete="list"
      aria-controls={mentions.options.length ? mentions.listId : undefined}
      aria-activedescendant={mentions.options.length ? mentions.optionId(mentions.active) : undefined}
      onSelect={(event) => {
        if (!composing.current && actions.mention && !checking) mentions.search(event.currentTarget);
      }}
      data-testid="composer"
      rows={1}
      value={text}
      disabled={!actions.editable}
      {...growth.fields}
      onCompositionStartCapture={() => {
        composing.current = true;
        mentions.dismiss();
        onTyping?.(true);
      }}
      onCompositionEndCapture={(event) => {
        composing.current = false;
        if (actions.mention) mentions.search(event.currentTarget);
      }}
      onBlur={() => {
        composing.current = false;
        mentions.dismiss();
        onTyping?.(false);
      }}
      onChange={(e) => {
        onTyping?.(e.target.value.length > 0);
        growth.change(e.nativeEvent);
        setText(e.target.value);
        if (!composing.current) mentions.search(e.currentTarget);
      }}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      placeholder={
        archived
          ? "This session is archived"
          : !actions.editable
            ? "Read-only session"
            : `Ask ${RUNTIMES[session.pendingRuntime?.runtime ?? session.runtime].label} to…`
      }
      aria-label="Prompt"
      className={cn(
        "block max-h-[220px] resize-none bg-transparent text-base outline-none placeholder:text-muted-foreground",
        compact
          ? "min-h-11 min-w-0 flex-1 px-1 py-2.5 leading-6 placeholder:truncate"
          : "min-h-[56px] w-full px-4 pt-3.5 pb-1 leading-relaxed lg:text-sm",
      )}
    />
  );
  const dictateButton = (
    <DictationButton
      dictation={dictation}
      className={cn(buttonVariants({ variant: "ghost", size: "icon" }), PAPERCLIP_CLASSES)}
    />
  );
  const controlButtons = (
    <>
      {showReplace ? (
        <Tooltip content="Stop this turn and run this instruction next">
          <Button
            type="button"
            variant="secondary"
            data-testid="interrupt-send"
            aria-label="Interrupt and send"
            disabled={!canSubmit}
            onClick={() => void submit(undefined, "interrupt")}
            className="rounded-full max-lg:min-h-11 max-lg:min-w-11"
          >
            {compact ? "Interrupt" : "Interrupt and send"}
          </Button>
        </Tooltip>
      ) : null}
      {steerMode === "hidden" ? null : (
        <Tooltip content={steerMode === "files" ? STEER_FILES_NOTE : STEER_TOOLTIP(steerShortcut)}>
          <span data-testid="composer-steer" className="inline-flex">
            <Button
              type="button"
              variant="secondary"
              data-testid="steer-send"
              disabled={steerMode === "files" || !canSubmit}
              title={steerMode === "files" ? STEER_FILES_NOTE : undefined}
              onClick={() => void submit(undefined, "steer")}
              className="rounded-full max-lg:min-h-11 max-lg:min-w-11"
            >
              {queue.isPending ? <Spinner /> : <CornerDownRight />}
              Steer
            </Button>
          </span>
        </Tooltip>
      )}
    </>
  );
  const sendButton = (
    <Button
      type="submit"
      size={queueLabel && !compact ? "default" : "icon"}
      disabled={!canSubmit || !canEnqueue}
      title={canEnqueue ? sendBlockedReason : (queueRefusal ?? "You can’t send a prompt in this session.")}
      aria-label={queueLabel ? "Add to queue" : "Send"}
      data-testid="send-prompt"
      className="rounded-full max-lg:min-h-11 max-lg:min-w-11"
    >
      {sending ? <Spinner /> : queueLabel ? <ListPlus /> : <ArrowUp className="size-[18px]" />}
      {queueLabel && !compact ? "Queue" : null}
    </Button>
  );

  return (
    <form
      onSubmit={submit}
      data-testid="composer-form"
      className={cn(
        "mx-auto w-full max-w-3xl",
        compact
          ? "px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]"
          : "px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-4",
      )}
    >
      {attachable ? (
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          data-testid="attach-file"
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      ) : null}
      {above}
      <HeldPrompts
        scope={draftScope}
        sessionId={session.id}
        onEdit={(body) => {
          exclude();
          setText(text ? `${text}\n${body}` : body);
          ref.current?.focus();
        }}
      />
      <div className="relative rounded-[22px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04),0_8px_24px_-12px_rgb(0_0_0/0.12)] motion-safe:transition-[border-color,box-shadow] focus-within:border-ring dark:shadow-none">
        <WorkGrowthFeedback
          canPrompt={
            canPrompt &&
            !archived &&
            !text.trimStart().startsWith("/") &&
            !tray.items.length &&
            !hasReferences
          }
          {...growth.selector}
        />
        <DictationBar dictation={dictation} />
        {(canAttach || interrupted) && tray.items.length > 0 ? (
          <div className="px-3 pt-3">
            <AttachmentTray queue={tray} refusalOf={refusalOf} />
          </div>
        ) : null}
        <p
          id={`${mentions.listId}-status`}
          role="status"
          aria-live="polite"
          className={mentions.status ? "px-4 pt-2 text-xs text-muted-foreground" : "sr-only"}
        >
          {mentions.status}
        </p>
        {mentions.options.length ? (
          <div
            id={mentions.listId}
            role="listbox"
            aria-label="Files in this checkout"
            className="absolute inset-x-0 bottom-full z-20 mb-1 max-h-[min(32dvh,16rem)] overflow-y-auto rounded-xl border bg-popover p-1 text-sm text-popover-foreground shadow-md"
          >
            {mentions.options.map((file, i) => (
              <button
                key={file.handle}
                id={mentions.optionId(i)}
                type="button"
                role="option"
                aria-selected={i === mentions.active}
                tabIndex={-1}
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void mentions.select(file.handle)}
                className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-muted aria-selected:bg-accent aria-selected:text-accent-foreground"
              >
                <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <bdi className="min-w-0 [overflow-wrap:anywhere]">{file.path}</bdi>
              </button>
            ))}
          </div>
        ) : null}
        {mentions.files.length ? (
          <ul aria-label="Selected file references" className="flex min-w-0 flex-wrap gap-1.5 px-3 pt-2">
            {mentions.files.map((file) => (
              <li key={file.handle} className="min-w-0 max-w-full">
                <button
                  type="button"
                  aria-label={`Remove reference ${file.path}`}
                  onClick={() => {
                    mentions.draft.remove(file.handle);
                    ref.current?.focus();
                  }}
                  className="flex min-h-11 max-w-full items-center gap-2 rounded-lg border bg-muted/50 px-2.5 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <FileText aria-hidden className="size-4 shrink-0" />
                  <bdi className="min-w-0 [overflow-wrap:anywhere]">{file.path}</bdi>
                  <X aria-hidden className="size-4 shrink-0" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {compact ? (
          <>
            <div className="flex min-w-0 items-end p-0.5">
              <Button
                ref={optionsButton}
                type="button"
                size="icon"
                variant="ghost"
                aria-label="Prompt options"
                aria-haspopup="dialog"
                aria-expanded={optionsOpen}
                onClick={() => setOptionsOpen(true)}
                className="size-11 rounded-full text-muted-foreground"
              >
                <Plus className="size-5" />
              </Button>
              {editor}
              {hasText ? null : dictateButton}
              {stop && nothingToSend ? stop : controlSends ? null : sendButton}
            </div>
            {controlSends ? (
              <div className="flex flex-wrap items-center justify-end gap-1.5 px-1 pb-1">
                {controlButtons}
                {sendButton}
              </div>
            ) : null}
          </>
        ) : (
          <>
            {editor}
            {/* Session controls (D-16, ref-1): model · reasoning · permission, driven only by GET /controls. On a phone
            the bar takes two rows (model · reasoning, then permission and the actions) so no chip is cut. */}
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pb-2">
              <div
                data-testid="composer-controls"
                className="flex min-w-0 basis-full items-center sm:basis-auto sm:flex-1"
              >
                <ModelPicker session={session} disabled={archived || !canConfigure} />
                {controls.data ? (
                  <>
                    {/* Renders nothing (divider included) for a model without efforts, windows or fast mode. */}
                    <ReasoningMenu
                      session={session}
                      controls={controls.data}
                      disabled={archived || !canConfigure}
                      leading={<ChipDivider />}
                    />
                    {phone ? null : (
                      <>
                        <ChipDivider />
                        <PermissionMenu
                          session={session}
                          controls={controls.data}
                          disabled={archived || !canConfigure}
                        />
                      </>
                    )}
                  </>
                ) : null}
              </div>
              {phone && controls.data ? (
                <PermissionMenu
                  session={session}
                  controls={controls.data}
                  disabled={archived || !canConfigure}
                />
              ) : null}
              <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5">
                {session.settings.pending && !phone ? pendingMarker : null}
                {dictateButton}
                {attachable ? (
                  <Tooltip content={ATTACH_HINT}>
                    <span className="inline-flex">
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={!canAttach}
                        data-testid="attach"
                        aria-label={ATTACH_HINT}
                        onClick={() => fileInput.current?.click()}
                        className={PAPERCLIP_CLASSES}
                      >
                        <Paperclip className="size-[18px]" />
                      </Button>
                    </span>
                  </Tooltip>
                ) : null}
                {controlButtons}
                {/* Stop lives in the agent bar above the card (ref-4): same `interrupt` mutation and test id. */}
                {sendButton}
              </div>
            </div>
          </>
        )}
      </div>
      {compact ? (
        <Sheet open={optionsOpen} onOpenChange={setOptionsOpen}>
          <SheetContent
            side="bottom"
            data-testid="composer-options"
            finalFocus={optionsButton}
            className="h-auto max-h-[85dvh] gap-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
          >
            <div aria-hidden className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" />
            <SheetTitle className="px-5 pt-3 pb-1 text-[15px]">Prompt options</SheetTitle>
            <div className="grid min-h-0 gap-0.5 overflow-y-auto px-2">
              {attachable ? (
                <button
                  type="button"
                  disabled={!canAttach}
                  data-testid="attach"
                  aria-label={ATTACH_HINT}
                  onClick={() => {
                    setOptionsOpen(false);
                    fileInput.current?.click();
                  }}
                  className="flex min-h-12 items-center gap-2.5 rounded-lg px-3 text-left text-[14px] outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-50"
                >
                  <Paperclip aria-hidden className="size-4 text-muted-foreground" />
                  <span className="flex-1">Attach files</span>
                  <span className="text-[12.5px] text-muted-foreground">
                    up to {WORK_PROMPT_MAX_ATTACHMENTS}
                  </span>
                </button>
              ) : null}
              <div data-testid="composer-controls" className="grid gap-0.5">
                <OptionRow label="Model">
                  <ModelPicker session={session} disabled={archived || !canConfigure} />
                </OptionRow>
                {controls.data ? (
                  <>
                    <ReasoningMenu
                      session={session}
                      controls={controls.data}
                      disabled={archived || !canConfigure}
                      row={(chip) => <OptionRow label="Thinking">{chip}</OptionRow>}
                    />
                    <OptionRow label="Permissions">
                      <PermissionMenu
                        session={session}
                        controls={controls.data}
                        disabled={archived || !canConfigure}
                      />
                    </OptionRow>
                  </>
                ) : null}
              </div>
              {below}
            </div>
          </SheetContent>
        </Sheet>
      ) : (
        below
      )}
      {hint || showPending ? (
        <p
          data-testid="composer-hint"
          className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 pt-1.5 text-xs text-muted-foreground"
        >
          {showPending ? pendingMarker : null}
          {hint ? (
            <span
              data-problem={problem ? "true" : undefined}
              className={cn("min-w-0 wrap-anywhere", problem && "text-destructive")}
            >
              {hint}
            </span>
          ) : null}
        </p>
      ) : null}
    </form>
  );
}
