"use client";

import {
  type AccountSourcePreview,
  CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
  type Device,
  type PermissionMode,
  type Project,
  type RuntimeCompatibility,
  type RuntimeId,
  type RuntimeInfo,
  type RuntimeMaintenanceStatus,
  runtimeAccountState,
  runtimeAccountStateText,
  runtimeCanStart,
  type StartFromReview,
  UPDATE_FOR_POOL_TEXT,
  WORK_PROMPT_MAX_ATTACHMENTS,
  WorkCheckoutConflict,
  type WorkLaunchReview,
  type WorkLaunchSource,
  type WorkProjectPerson,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Rocket } from "lucide-react";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FolderSnapshotDialog } from "@/components/local-folders/folder-snapshot-dialog";
import { useGrain } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useAccountPoolPreview } from "@/lib/account-pool-queries";
import { errorMessage, isApiError } from "@/lib/api";
import { useAttachmentsConfig } from "@/lib/attachment-queries";
import { handOverFirstPrompt } from "@/lib/first-prompt-draft";
import { defaultAudience, isStartable } from "@/lib/new-session-groups";
import { readNewSessionPrefs, saveNewSessionModel, saveNewSessionPrefs } from "@/lib/new-session-prefs";
import {
  type NewSessionStartDeps,
  type NewSessionStartResult,
  newSessionStartApi,
  startNewSession,
} from "@/lib/new-session-start";
import { signedInMe, useMe } from "@/lib/queries";
import type { DraftAudience } from "@/lib/session-visibility";
import { useDictation } from "@/lib/use-dictation";
import { cn } from "@/lib/utils";
import { admissionScope, WorkLaunch } from "@/lib/work-admission";
import { type LaunchChoice, LaunchIntent } from "@/lib/work-launch";
import { useCreationTargets } from "@/lib/work-project-creation-queries";
import { useWorkProjects } from "@/lib/work-project-queries";
import {
  checkoutViewer,
  currentCheckoutViewer,
  useCreateWorkSession,
  useDevices,
  useProjects,
  useRuntimeControls,
  useScratchBlock,
  useWorkZonePreferences,
} from "@/lib/workzone-queries";
import { ChatLaunchReaders, LaunchReviewPanel, launchTargetProblem } from "./chat-launch";
import { InitialCheckoutChoice } from "./checkout-choice";
import { attachmentGate } from "./image-gate";
import { isShown, RUNTIMES } from "./meta";
import { AccountProblemLine } from "./new-session/account-problem-line";
import { AdmissionRequest, type WaitingLaunch } from "./new-session/admission";
import {
  buildCreateRequest,
  deviceLabel,
  effortOptions,
  modelGroups,
  modeOptions,
  type NewSessionDraft,
  type NoFolderCase,
  noFolderCase,
  prefillFromPrefs,
  RUNTIME_IDS,
  type RuntimeReadiness,
  readyStatusText,
  scratchBlocker,
  scratchChoices,
  startBlockerText,
  writerBlocker,
} from "./new-session/model";
import { chosenModelOf } from "./new-session/model-chip";
import { NoFolderState } from "./new-session/no-folder-state";
import {
  firstPromptRefusals,
  PROMPT_LABEL,
  PromptBox,
  sendableFiles,
  useLocalFileTray,
} from "./new-session/prompt-box";
import { SummaryChips } from "./new-session/summary-chips";
import { keptPick, preferencesForStart, resolveStartMode } from "./new-session-mode";
import { TOUCH } from "./new-session-sections";
import { NewSessionVisibilityLine } from "./visibility/new-session-visibility-line";
import type { NewSessionPreselect } from "./work-zone-context";

/** "Leo Park" · "Leo Park and Pia Gómez" · "Leo Park, Pia Gómez and 2 more". */
function namesOf(names: readonly string[]): string {
  const [a, b] = names;
  if (names.length === 1 || !b) return a ?? "";
  return names.length === 2 ? `${a} and ${b}` : `${a}, ${b} and ${names.length - 2} more`;
}

/**
 * An agent on the chosen device (D-04, PD-13): installed and signed in, and not a version that can't run sessions
 * (`broken`); an `unsupported` version stays usable with a warning. `whoUpdates` ends the note: "ask Owen to update".
 * 07.18 (PD-17): an agent the account pool serves on that device (`source`, from the preview) needs no sign-in there.
 * The Model surface shows the note on the agent's group (UI-SPEC § 1.4).
 * ADR-0134: `maintenance` (the owner's and admins' view of the device) says when a missing agent is on its way.
 */
export function runtimeCardState(
  info: RuntimeInfo | undefined,
  compat: RuntimeCompatibility | undefined,
  whoUpdates: string,
  source?: AccountSourcePreview,
  maintenance?: RuntimeMaintenanceStatus,
): RuntimeReadiness {
  if (!info?.installed) {
    const note = !maintenance?.canUpdate
      ? "Not installed on this device"
      : maintenance.state !== "idle"
        ? "Installing on this device…"
        : "Not installed on this device · install it in Settings › Devices";
    return { ready: false, note, tone: "muted" };
  }
  if (info.unavailable) return { ready: false, note: CODEX_SANDBOX_UNAVAILABLE_MESSAGE, tone: "destructive" };
  // 07.18.1 (D-13): the pool would serve it, but the device's app is too old for the model proxy.
  const account = runtimeAccountState(info, source);
  if (account === "update_needed") return { ready: false, note: UPDATE_FOR_POOL_TEXT, tone: "warning" };
  if (!runtimeCanStart(account)) {
    if (info.loggedIn) return { ready: false, note: runtimeAccountStateText(account), tone: "warning" };
    return { ready: false, note: "Not signed in on this device", tone: "muted" };
  }
  const version = info.version ?? "This version";
  if (compat === "broken") {
    return { ready: false, note: `${version} can't run sessions · ${whoUpdates}`, tone: "destructive" };
  }
  if (compat === "unsupported") {
    return { ready: true, note: `${version} is older than supported · ${whoUpdates}`, tone: "warning" };
  }
  return { ready: true, note: null, tone: "muted" };
}

/** Who can update a device's CLIs, as the end of the agent's note. */
export function whoUpdates(
  device: Pick<Device, "ownerUserId" | "ownerName">,
  meId: string | undefined,
): string {
  return device.ownerUserId === meId
    ? "update it in Settings › Devices"
    : `ask ${device.ownerName ?? "its owner"} to update`;
}

/**
 * The create request's audience was refused (07.9-06: 422 `audience_outside_project` / `team_not_assigned`, entry ids
 * only): the dialog words it with the names it showed in the draft (UI-SPEC Copy "Refusal (inline)", D-04, D-13), e.g.
 * "Leo Park isn't in Customer portal anymore. Choose who can see it again." Null when it is another error, or when no
 * refused id is one the draft named (the API's own message is shown then).
 */
export function audienceRefusal(
  err: unknown,
  draft: DraftAudience | null,
  project: Pick<Project, "deviceName" | "teamProject"> | null,
): string | null {
  if (!isApiError(err, 422) || !draft || !project) return null;
  const details = err.details as { ids?: unknown } | null | undefined;
  const ids = Array.isArray(details?.ids)
    ? details.ids.filter((x): x is string => typeof x === "string")
    : [];
  const again = "Choose who can see it again.";
  const tp = project.teamProject;
  if (err.code === "audience_outside_project" && draft.kind === "people") {
    const names = draft.people.filter((p) => ids.includes(p.userId)).map((p) => p.name);
    if (names.length === 0) return null;
    const one = names.length === 1;
    return tp
      ? `${namesOf(names)} ${one ? "isn't" : "aren't"} in ${tp.name} anymore. ${again}`
      : `${namesOf(names)} can't use ${project.deviceName} anymore. ${again}`;
  }
  if (err.code === "team_not_assigned" && draft.kind === "teams" && tp) {
    const names = draft.teams.filter((t) => ids.includes(t.id)).map((t) => t.name);
    if (names.length === 0) return null;
    return `${namesOf(names)} ${names.length === 1 ? "isn't" : "aren't"} assigned to ${tp.name} anymore. ${again}`;
  }
  return null;
}

/**
 * Start (T-07.22-31-01): the one request builder (`buildCreateRequest`, plan 16) and plan 21's `startNewSession`, which
 * carries the prompt in the create request without files, or creates first, uploads the files into the session's
 * conversation and queues the prompt with them (ADR-0045). The API decides every field again.
 */
export async function startFromDraft(
  draft: NewSessionDraft | StartFromReview,
  files: readonly File[],
  deps: NewSessionStartDeps = newSessionStartApi,
  onProgress?: (text: string) => void,
): Promise<NewSessionStartResult & { checkoutPending?: true }> {
  if ("origin" in draft) return startNewSession({ request: draft, body: "", files }, deps);
  let checkoutPending = false;
  const result = await startNewSession(
    { request: buildCreateRequest(draft), body: draft.prompt, files, ...(onProgress ? { onProgress } : {}) },
    {
      ...deps,
      create: async (request) => {
        const created = await deps.create(request);
        checkoutPending =
          "checkoutConflict" in created && WorkCheckoutConflict.safeParse(created.checkoutConflict).success;
        return created;
      },
    },
  );
  // A failed upload hands the unsent draft to the composer. Its session can resolve a pending start there.
  return checkoutPending && !result.restored ? { ...result, checkoutPending: true } : result;
}

/** What the next New session opens on (D-10, R4): the folder, the agent and that agent's model and effort. */
export function rememberStart(
  s: { folderId: string; runtime: RuntimeId; model: string; effort: string },
  storage?: Storage | null,
): void {
  saveNewSessionPrefs({ projectId: s.folderId, runtime: s.runtime }, storage);
  saveNewSessionModel(
    s.runtime,
    {
      ...(s.model !== "default" ? { model: s.model } : {}),
      ...(s.effort !== "default" ? { effort: s.effort } : {}),
    },
    storage,
  );
}

/**
 * Which § 1.8 state New session shows with no folder (D-12): `canCreate` is `GET /work-projects`' `viewerCan.create`,
 * `targets` the devices `GET /work-projects/creation-targets` offers, and the viewer's own desktop device (from
 * `GET /devices`) also counts as a place for a first project. Every list is the API's; this only words it.
 */
export function noFolderCaseFor(s: {
  canCreate: boolean;
  targets: number;
  devices: readonly Pick<Device, "ownerUserId" | "hostKind">[];
  meId: string | undefined;
}): NoFolderCase {
  const ownDesktop = !!s.meId && s.devices.some((d) => d.ownerUserId === s.meId && d.hostKind === "desktop");
  return noFolderCase({ canCreate: s.canCreate, targets: s.targets, ownDesktop });
}

export const NEW_SESSION_DESCRIPTION =
  "Describe the task. The folder, where it runs, permissions and model are below.";

/**
 * The dialog's layout (UI-SPEC § 1.1, § 1.2, § 1.7), from the parts the dialog assembles: the question, the prompt, the
 * chips, Visible to and the account line, then the footer with the status and Start. With no folder at all, `empty`
 * replaces everything above the footer and the footer keeps only Cancel (§ 1.8).
 */
export function NewSessionView({
  formRef,
  chatLabel,
  onSubmit,
  onKeyDown,
  prompt,
  chips,
  visibility,
  account,
  empty,
  status,
  ready,
  error,
  canSubmit,
  pending,
  onCancel,
}: {
  formRef?: Ref<HTMLFormElement> | undefined;
  chatLabel?: string | undefined;
  onSubmit: (e: FormEvent<HTMLFormElement>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLFormElement>) => void;
  prompt: ReactNode;
  chips: ReactNode;
  visibility: ReactNode;
  account: ReactNode;
  /** The no-folder state; set = no prompt, chips, visibility or Start. */
  empty: ReactNode;
  /** Why Start can't be pressed yet (or the upload progress); null = ready. */
  status: string | null;
  /** The ready line ("Runs on Company server with Claude Code"). */
  ready: string | null;
  error: string | null;
  canSubmit: boolean;
  pending: boolean;
  onCancel: () => void;
}) {
  const hasEmpty = empty !== null && empty !== undefined && empty !== false;
  return (
    <form ref={formRef} onSubmit={onSubmit} onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col">
      <DialogHeader className="pb-2">
        <DialogTitle className="font-semibold text-lg">{PROMPT_LABEL}</DialogTitle>
        <DialogDescription className={chatLabel ? undefined : "sr-only"}>
          {chatLabel
            ? `From ${chatLabel} · Review the task and readers before starting.`
            : NEW_SESSION_DESCRIPTION}
        </DialogDescription>
      </DialogHeader>
      <div className="scrollbar-thin flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden px-5 pt-2 pb-5">
        {hasEmpty ? (
          empty
        ) : (
          <>
            {prompt}
            <div className="grid min-w-0 gap-1">
              {chips}
              {visibility ? (
                <section aria-label="Visibility" className="mt-1 min-w-0">
                  {visibility}
                </section>
              ) : null}
              {account}
            </div>
          </>
        )}
      </div>
      <DialogFooter className="flex-col gap-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 text-[13px] sm:flex-1">
          {hasEmpty ? null : error ? (
            <p role="alert" className="font-medium text-destructive leading-snug">
              {error}
            </p>
          ) : (
            <p
              id="new-session-status"
              data-testid="new-session-status"
              className={cn(
                "text-muted-foreground",
                status ? "wrap-anywhere leading-snug" : "truncate max-sm:hidden",
              )}
            >
              {status ?? ready}
            </p>
          )}
        </div>
        <div
          className={cn("grid gap-2 sm:flex", hasEmpty ? "grid-cols-1" : "grid-cols-[auto_minmax(0,1fr)]")}
        >
          <Button type="button" variant="outline" onClick={onCancel} className={TOUCH}>
            Cancel
          </Button>
          {hasEmpty ? null : (
            <Button
              type="submit"
              disabled={!canSubmit}
              aria-describedby={status && !error ? "new-session-status" : undefined}
              data-testid="start-session"
              className={TOUCH}
            >
              {pending ? <Spinner /> : <Rocket aria-hidden />}
              {chatLabel ? "Review session" : "Start session"}
            </Button>
          )}
        </div>
      </DialogFooter>
    </form>
  );
}

/** While the lists load: the chip row's own shape, so nothing jumps when they arrive. */
function ChipsLoading() {
  return (
    <div aria-busy="true" className="flex flex-wrap items-center gap-1.5">
      <span className="sr-only">Loading your folders</span>
      {["w-36", "w-32", "w-24", "w-28"].map((w) => (
        <Skeleton key={w} className={cn("h-8 rounded-lg max-md:h-11", w)} />
      ))}
    </div>
  );
}

/** While the no-folder case is being decided (the viewer's rights and the devices that can take a project). */
function EmptyLoading() {
  return (
    <div aria-busy="true" className="grid justify-items-center px-5 py-10">
      <span className="sr-only">Loading</span>
      <Spinner />
    </div>
  );
}

type ChatStart = { source: WorkLaunchSource; label: string; viewer: string };

/** Keep a single mounted chooser for the exact menu, source and signed-in reader. */
export function useChatLaunch(source: WorkLaunchSource | null, label: string) {
  const trigger = useRef<HTMLButtonElement>(null);
  const viewer = checkoutViewer(signedInMe(useMe({ enabled: false })));
  const allowed = useGrain("work_session.create") !== "off";
  const enabled = !!(source && viewer && allowed);
  const [active, setActive] = useState<ChatStart | null>(null);
  const current =
    enabled && active?.viewer === viewer && JSON.stringify(active?.source) === JSON.stringify(source)
      ? active
      : null;
  useEffect(() => {
    if (!current && active) setActive(null);
  }, [active, current]);
  return {
    trigger,
    enabled,
    open() {
      if (!source || !viewer || !enabled) return;
      requestAnimationFrame(() => setActive({ source, label, viewer }));
    },
    dialog: current ? (
      <NewSessionDialog
        open
        chatLaunch={current}
        onOpenChange={(open) => {
          if (open) return;
          setActive(null);
          requestAnimationFrame(() => trigger.current?.focus());
        }}
      />
    ) : null,
  };
}

/** Restore once after React mounts the draft, before the dialog can recover focus to its container. */
export function restoreDraftPrompt(
  restore: { current: boolean },
  prompt: Pick<HTMLTextAreaElement, "isConnected" | "focus"> | null,
) {
  if (!restore.current || !prompt?.isConnected) return;
  restore.current = false;
  prompt.focus();
}

/**
 * Start a Work Zone session (07.22 D-10, D-11, D-12, UI-SPEC § 1): "What are we working on?" with the cursor in the
 * prompt, then one row of four prefilled chips — Folder · Where it runs · Permission mode · Model — then Visible to, and
 * the account line only when no shared account is free. Every developer choice of the old form is one chip away and
 * Start sends the same request. With no folder at all the dialog offers a first project instead (never a console
 * command). The API decides every start.
 */
export function NewSessionDialog({
  open,
  onOpenChange,
  initialProjectId,
  initialTarget,
  chatLaunch,
}: {
  chatLaunch?: ChatStart;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialProjectId?: string | undefined;
  /** A repository or a team project to preselect (the Work Zone sidebar's "+", 07.10-05); wins over the id. */
  initialTarget?: NewSessionPreselect | undefined;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const projects = useProjects();
  const devices = useDevices({ folders: true });
  const create = useCreateWorkSession();
  const workProjects = useWorkProjects();
  // Pairing (and so the way to a computer) leaves with the Work Zone module's `device.pair` (07.3, D-01).
  const canPair = useGrain("device.pair") !== "off";
  const me = useMe({ enabled: false });
  const meId = me.data?.user.id;
  const signedIn = signedInMe(me);
  const viewer = checkoutViewer(signedIn);
  const scope = signedIn && viewer ? admissionScope(signedIn) : null;
  const intent = useMemo(() => (chatLaunch ? new LaunchIntent(chatLaunch.source) : null), [chatLaunch]);
  const [review, setReview] = useState<WorkLaunchReview | null>(null);
  const [people, setPeople] = useState<WorkProjectPerson[]>([]);
  useEffect(() => () => intent?.discard(), [intent]);
  const [waiting, setWaiting] = useState<WaitingLaunch | null>(null);
  const request = waiting?.viewer === viewer ? waiting : null;
  const live = useRef(false);
  const show = useRef(onOpenChange);
  useEffect(() => {
    show.current = onOpenChange;
  }, [onOpenChange]);
  useEffect(() => {
    live.current = true;
    const launch = !chatLaunch && scope && viewer ? WorkLaunch.resume(scope) : null;
    if (viewer && launch) {
      setWaiting({ viewer, launch, receipt: null });
      show.current(true);
    } else setWaiting(null);
    return () => {
      live.current = false;
    };
  }, [chatLaunch, scope, viewer]);
  const [checkout, setCheckout] = useState<{ id: string; viewer: string | null } | null>(null);
  const submitting = useRef(false);
  const reviewing = useRef(false);
  const restorePrompt = useRef(false);
  useLayoutEffect(() => {
    if (open && !checkout && !review && !request) restoreDraftPrompt(restorePrompt, promptRef.current);
  }, [open, checkout, review, request]);
  const [snapshot, setSnapshot] = useState(false);
  useEffect(() => {
    if (!open) setSnapshot(false);
  }, [open]);

  const scratch = useScratchBlock();
  const available = useMemo(
    () => [
      ...(projects.data ?? []).filter((p) => p.available && (!chatLaunch || p.kind !== "scratch")),
      ...(chatLaunch ? [] : scratchChoices(scratch.data)),
    ],
    [chatLaunch, projects.data, scratch.data],
  );
  const deviceList = devices.data ?? [];
  const [folderId, setFolderId] = useState<string | null>(null);
  const [selectedHost, setSelectedHost] = useState<string>();
  function selectFolder(id: string | null) {
    setFolderId(id);
    if (chatLaunch) setSelectedHost(available.find((p) => p.id === id)?.deviceId);
  }
  const [runtime, setRuntime] = useState<RuntimeId>("claude-code");
  const [model, setModel] = useState("default");
  const [effort, setEffort] = useState("default");
  /** A mode the person chose in this dialog (null = follow their preference); reset on every open (D-04). */
  const [picked, setPicked] = useState<PermissionMode | null>(null);
  // 07.13.1.1.3 (D-04, ADR-0050): the person's own start preference, read fresh on each open.
  const prefs = useWorkZonePreferences(open);
  const [worktree, setWorktree] = useState(false);
  const [prompt, setPrompt] = useState("");
  // 07.13.1.1.5 D-06: the first prompt takes the voice like every composer; closing the dialog drops a recording.
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const dictation = useDictation({
    textareaRef: promptRef,
    value: prompt,
    onValueChange: setPrompt,
    disabled: !open,
  });
  const cancelDictation = dictation.cancel;
  useEffect(() => {
    if (!open) cancelDictation();
  }, [open, cancelDictation]);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startWhenReady, setStartWhenReady] = useState(false);
  /** Files uploading during Start (§ 1.7 status 6). */
  const [uploading, setUploading] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  /** Who the session will be visible to (Surface 3): the project's default until Change picks another (draft). */
  const [audience, setAudience] = useState<DraftAudience | null>(null);
  /** The folder was prefilled for this opening (a list refresh keeps the person's choice). */
  const prefilled = useRef(false);
  /** The remembered model waits for its agent's catalog on the chosen device (R4), once per opening. */
  const restoreModel = useRef(false);
  /** A folder chosen from a project just created, kept until `GET /projects` lists it. */
  const awaitingFolder = useRef<string | null>(null);

  // Opening the dialog starts on the viewer's last agent; its remembered model follows once the catalog loads.
  useEffect(() => {
    if (!open) {
      prefilled.current = false;
      setStartWhenReady(false);
      return;
    }
    setPicked(null);
    setError(null);
    setRuntime(readNewSessionPrefs().runtime ?? "claude-code");
    setModel("default");
    setEffort("default");
    restoreModel.current = true;
  }, [open]);

  // The folder (§ 1.4 prefill order): the preselect target, the last one used and online, the first online, the first.
  useEffect(() => {
    if (!open) return;
    const listed = (id: string | null) => id !== null && available.some((p) => p.id === id);
    if (awaitingFolder.current) {
      if (listed(awaitingFolder.current)) {
        if (chatLaunch) setSelectedHost(available.find((p) => p.id === awaitingFolder.current)?.deviceId);
        awaitingFolder.current = null;
      }
      return;
    }
    if (prefilled.current && (chatLaunch || listed(folderId))) return;
    const prefs = readNewSessionPrefs();
    const next =
      chatLaunch && prefs.projectId
        ? prefs.projectId
        : prefillFromPrefs({
            folders: available,
            target: initialTarget ?? initialProjectId,
            prefs,
          }).folderId;
    setFolderId(next);
    if (chatLaunch) setSelectedHost(available.find((p) => p.id === next)?.deviceId);
    if (available.length > 0) prefilled.current = true;
  }, [open, available, initialTarget, initialProjectId, folderId, chatLaunch]);

  const project = available.find((p) => p.id === folderId) ?? null;
  // Choosing another folder (or reopening the dialog) resets the line to that folder's default (D-03): the team
  // project's (Project or Only me) or Project on a personal one. A list refresh of the same folder keeps it.
  const teamProjectId = project?.teamProject?.id ?? null;
  const placeKey = open && project ? `${project.id}|${teamProjectId ?? ""}` : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the place changes, not on each list refresh
  useEffect(() => {
    setAudience(defaultAudience(project));
    setPeople([]);
  }, [placeKey]);

  const device = deviceList.find((d) => d.id === project?.deviceId) ?? null;
  const updater = device ? whoUpdates(device, meId) : "";
  // ADR-0127: in someone else's folder, its own sharing may allow more than their device does.
  const sharedFolderId = project?.sharedBy ? project.id : undefined;
  // 07.18 (D-11, PD-17): what a new session on this device would run on; while it loads, or on an error, nothing.
  const preview = useAccountPoolPreview(open ? (device?.id ?? null) : null, sharedFolderId);
  // 07.18.1 (D-12): until the preview answers, the device list's own answer (same server rule), so a pool-served
  // runtime is not passed over while it loads.
  const pool = device ? (preview.data ?? device.accountSources) : undefined;
  const readiness = useMemo(() => {
    const of = (id: RuntimeId) =>
      runtimeCardState(
        device?.runtimes.find((r) => r.id === id),
        device?.runtimeCompatibility?.[id],
        updater,
        pool?.[id],
        device?.runtimeMaintenance?.runtimes.find((r) => r.runtime === id),
      );
    return { "claude-code": of("claude-code"), codex: of("codex") } satisfies Record<
      RuntimeId,
      RuntimeReadiness
    >;
  }, [device, updater, pool]);

  // R6: both agents' catalogs while the dialog is open (both cached), so the Model surface lists them side by side.
  const claudeControls = useRuntimeControls(open ? device?.id : null, "claude-code", sharedFolderId);
  const codexControls = useRuntimeControls(open ? device?.id : null, "codex", sharedFolderId);
  const controls = runtime === "claude-code" ? claudeControls : codexControls;
  const rc = controls.data && controls.data.runtime === runtime ? controls.data : undefined;
  const where = project ? deviceLabel(project, deviceList, meId) : "";
  const groups = useMemo(
    () =>
      modelGroups({
        controls: { "claude-code": claudeControls.data, codex: codexControls.data },
        // Without a device yet nothing is decided: no agent is marked not ready.
        readiness: device
          ? readiness
          : {
              "claude-code": { ready: true, note: null, tone: "muted" },
              codex: { ready: true, note: null, tone: "muted" },
            },
        device: where,
      }),
    [claudeControls.data, codexControls.data, readiness, device, where],
  );
  const chosen = chosenModelOf(groups, runtime, model);
  // Automatic is refused on a model without auto mode; with the default model, the catalog's default decides.
  const modeModel = chosen ?? rc?.models.find((m) => m.available && isShown(m) && m.isDefault) ?? undefined;
  const efforts = effortOptions(chosen);
  const options = useMemo(
    () => modeOptions({ controls: rc, runtime, model: modeModel }),
    [rc, runtime, modeModel],
  );

  // The remembered model and effort of this agent, once its catalog on this device is in (R4); afterwards a choice the
  // device, agent or model does not offer falls back to its default.
  useEffect(() => {
    if (!rc) return;
    if (restoreModel.current) {
      restoreModel.current = false;
      const p = readNewSessionPrefs();
      const r = prefillFromPrefs({ folders: [], target: undefined, prefs: { ...p, runtime }, controls: rc });
      setModel(r.model);
      setEffort(r.effort);
      return;
    }
    if (!chatLaunch && model !== "default" && !chosen) setModel("default");
  }, [chatLaunch, rc, runtime, model, chosen]);
  useEffect(() => {
    if (effort !== "default" && !efforts.some((e) => e.value === effort)) setEffort("default");
  }, [effort, efforts]);

  const startOptions = useMemo(
    () => options.map((o) => ({ value: o.value, available: o.available })),
    [options],
  );
  // A pick the device, agent or model now shown does not offer is dropped for good (review IN-05).
  useEffect(() => {
    setPicked((p) => keptPick(p, startOptions));
  }, [startOptions]);
  // The mode shown: a pick the device offers, else the preference lowered to what it offers, with the note (D-04).
  const {
    mode,
    note: modeNote,
    remember,
  } = resolveStartMode({
    prefs: preferencesForStart(prefs),
    picked,
    options: startOptions,
    optionsFinal: !!rc,
  });

  // Prefer an agent that is ready on the chosen device.
  useEffect(() => {
    if (chatLaunch || !device || readiness[runtime].ready) return;
    const alt = RUNTIME_IDS.find((id) => readiness[id].ready);
    if (alt) {
      setRuntime(alt);
      setModel("default");
      setEffort("default");
    }
  }, [chatLaunch, device, runtime, readiness]);

  // R2: the first prompt's files wait in this browser until Start (Phase 4 rule: no paperclip when attachments are
  // off). The screen mirrors the API, which decides every upload again: the cap, the size, the deny list, and an image
  // the chosen model can't read is decided as a file. A refused file shows why and stays out of Start.
  const filesConfig = useAttachmentsConfig();
  const attachEnabled = !chatLaunch && filesConfig.data?.enabled === true;
  const maxBytes = filesConfig.data?.maxBytes;
  const limits = useMemo(
    () => (attachEnabled && maxBytes ? { maxBytes, maxPerMessage: WORK_PROMPT_MAX_ATTACHMENTS } : null),
    [attachEnabled, maxBytes],
  );
  const tray = useLocalFileTray(limits, (f) => {
    const gate = attachmentGate({
      model: modeModel,
      file: { contentType: f.type, name: f.name, size: f.size },
    });
    return gate.ok ? null : gate.reason;
  });
  const refusals = firstPromptRefusals(tray.items, { model: modeModel });
  const files = sendableFiles(tray.items, refusals);
  const agent = RUNTIMES[runtime].label;
  const agentReady = readiness[runtime].ready;
  // Review WR-03: Start waits for the device's controls, so the mode it sends was resolved on the real catalog (a
  // failed request does not block: the dialog then starts on Ask first).
  const controlsLoading = !!device && !rc && controls.isPending;
  const hostError = writerBlocker(device);
  const folderError = hostError ?? scratchBlocker(project, scratch.data);
  function reviewBlocker() {
    if (!chatLaunch || projects.isPending || controlsLoading || devices.isPending) return null;
    const target = launchTargetProblem(folderId, project, device, readiness[runtime], selectedHost ?? null);
    if (target) return target;
    if (!rc || !modeModel?.available || (model !== "default" && !chosen))
      return "Choose an available model for this device.";
    if (!options.some((o) => o.value === mode && o.available)) return "Choose an available permission mode.";
    if (chatLaunch.source.kind === "ai_chat" && mode === "fullAccess")
      return "Choose a different permission mode for AI chat.";
    if (worktree) return "Turn off separate copy for a session started from chat.";
    return prompt.trim() ? null : "Write the first task.";
  }
  const launchBlocker = reviewBlocker();
  const choice: LaunchChoice | null =
    intent &&
    chatLaunch?.viewer === viewer &&
    project &&
    meId &&
    device &&
    modeModel &&
    !folderError &&
    !launchBlocker &&
    !devices.isPending &&
    !controlsLoading &&
    agentReady
      ? {
          projectId: project.id,
          projectName: project.name,
          deviceId: device.id,
          deviceName: device.name,
          viewerId: meId,
          hostId: device.ownerUserId,
          runtime,
          settings: {
            model: modeModel.id,
            permissionMode: mode,
            ...(effort === "default" ? {} : { effort }),
          },
          task: prompt,
          extraReaders: people.map((p) => p.userId),
        }
      : null;
  const choiceKey = JSON.stringify(choice);
  const previousChoice = useRef(choiceKey);
  useEffect(() => {
    if (!intent || previousChoice.current === choiceKey) return;
    previousChoice.current = choiceKey;
    intent.discard();
    setReview(null);
    setError(null);
  }, [intent, choiceKey]);
  const blocker =
    folderError ??
    launchBlocker ??
    startBlockerText({
      loading: projects.isPending,
      folder: project,
      device: where,
      agent,
      agentReady,
      controlsLoading,
      uploading,
    });
  // Review WR-07: Start waits for a dictation of the first prompt to land.
  const canSubmit =
    (!chatLaunch || !!choice) &&
    !request &&
    !!viewer &&
    !checkout &&
    !!project &&
    !folderError &&
    isStartable(project) &&
    agentReady &&
    !controlsLoading &&
    !starting &&
    dictation.phase === "idle";
  // Enter pressed while only the device's controls are still loading: the start waits for them instead of dropping the
  // keypress, and goes as soon as they arrive (or is forgotten if something else now blocks it).
  const waitingOnControls =
    !chatLaunch &&
    !checkout &&
    !!project &&
    !folderError &&
    isStartable(project) &&
    agentReady &&
    controlsLoading &&
    !starting &&
    dictation.phase === "idle";
  useEffect(() => {
    if (!startWhenReady) return;
    if (canSubmit) {
      setStartWhenReady(false);
      formRef.current?.requestSubmit();
    } else if (!waitingOnControls) setStartWhenReady(false);
  }, [startWhenReady, canSubmit, waitingOnControls]);

  async function onSubmit(e?: FormEvent, confirmed?: WorkLaunchReview, summary?: string) {
    e?.preventDefault();
    // Review WR-07: never start while the first prompt is being dictated (the speech would be lost).
    if (dictation.phase !== "idle") return;
    if (!project) return setError("Choose a folder");
    if (!canSubmit || submitting.current || !viewer || !scope || currentCheckoutViewer(qc) !== viewer) return;
    const valid = () => live.current && currentCheckoutViewer(qc) === viewer;
    const remote = project.kind !== "scratch" && device?.ownerUserId !== meId;
    let approved: StartFromReview | undefined;
    let launch: WorkLaunch | null = null;
    if (chatLaunch) {
      if (!intent || !choice) return;
      if (!confirmed) {
        reviewing.current = true;
        submitting.current = true;
        setStarting(true);
        setError(null);
        try {
          const answer = await intent.review(choice, summary);
          if (valid()) setReview(answer);
        } catch (err) {
          if (!valid() || (err instanceof DOMException && err.name === "AbortError")) return;
          if (isApiError(err) && [401, 403, 404, 409].includes(err.status)) {
            intent.discard();
            setReview(null);
            setError(
              "Review unavailable. Check that the source, readers and destination still allow this handoff.",
            );
            requestAnimationFrame(() => promptRef.current?.focus());
          } else
            setError(
              isApiError(err)
                ? errorMessage(err)
                : "Check your task, readers and destination, then review again.",
            );
        } finally {
          reviewing.current = false;
          submitting.current = false;
          if (valid()) setStarting(false);
        }
        return;
      }
      try {
        approved = intent.confirm(choice, confirmed);
        launch = WorkLaunch.begin(scope, approved.operationId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Review this session again.");
        return;
      }
    } else if (remote) launch = WorkLaunch.begin(scope);
    const operationId = launch?.operationId ?? crypto.randomUUID();
    const draft: NewSessionDraft = {
      folder: project,
      runtime,
      mode,
      remember,
      worktree,
      audience,
      model,
      effort,
      prompt,
    };
    const rememberDraft = () => {
      if (draft.folder.kind !== "scratch")
        rememberStart({ folderId: draft.folder.id, runtime, model, effort });
    };
    const wait = (launch: WorkLaunch, receipt: WaitingLaunch["receipt"]) => {
      if (receipt) launch.track(receipt);
      if (approved) {
        intent?.discard();
        setReview(null);
        setPrompt("");
        setPeople([]);
      }
      setWaiting({
        viewer,
        launch,
        receipt,
        retry: async () => {
          if (approved && !launch.canRetry(approved.operationId))
            throw new Error("Check this request in the original workspace.");
          await submit();
        },
        onReady(id) {
          rememberDraft();
          // Recovered reads never post a prompt. The composer lets the author confirm their local files.
          if (files.length)
            handOverFirstPrompt({
              sessionId: id,
              body: prompt,
              files: [...files],
              reason: "Review your files before sending.",
            });
        },
      });
    };
    async function submit() {
      if (!valid() || submitting.current) return;
      submitting.current = true;
      setError(null);
      setStarting(true);
      try {
        // `create` is the mutation, so the session list and the start preference refresh (plan 21).
        const result = await startFromDraft(
          approved ?? draft,
          files,
          {
            ...newSessionStartApi,
            create: async (body) => {
              const created = await create.mutateAsync({ ...body, operationId });
              if (!valid()) throw new Error("This workspace changed.");
              return created;
            },
          },
          () => setUploading(files.length),
        );
        if (!valid()) return;
        if ("pending" in result) {
          if (!launch) throw new Error("Check this request in the original workspace.");
          wait(launch, result.pending);
          return;
        }
        launch?.forget();
        setWaiting(null);
        rememberDraft();
        if (result.checkoutPending) {
          setCheckout({ id: result.sessionId, viewer });
          return;
        }
        openSession(result.sessionId);
      } catch (err) {
        if (!valid()) return;
        if (
          launch &&
          isApiError(err) &&
          (err.isNetwork || err.status >= 500 || err.code === "invalid_response")
        ) {
          wait(launch, null);
          return;
        }
        launch?.forget();
        setWaiting(null);
        if (approved) {
          intent?.discard();
          setReview(null);
          setError("The request could not start. Check the destination and review the task again.");
        } else setError(audienceRefusal(err, audience, project) ?? errorMessage(err));
      } finally {
        submitting.current = false;
        setStarting(false);
        setUploading(0);
      }
    }
    await submit();
  }

  /** ⌘/Ctrl + Enter anywhere starts; in the prompt, Enter starts and Shift + Enter breaks the line (the composer's rule). */
  function onFormKeyDown(e: KeyboardEvent<HTMLFormElement>) {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    // Review WR-07: while dictating, the dictation owns Enter (its window listener runs first); nothing starts here.
    if (dictation.phase !== "idle") {
      if (!(e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)) e.preventDefault();
      return;
    }
    const inPrompt = (e.target as HTMLElement).id === "first-prompt";
    if (!(e.metaKey || e.ctrlKey) && !(inPrompt && !e.shiftKey)) return;
    e.preventDefault();
    if (canSubmit) formRef.current?.requestSubmit();
    else if (waitingOnControls) setStartWhenReady(true);
  }

  function finishDraft() {
    setWaiting(null);
    setCheckout(null);
    setPrompt("");
    tray.reset();
    onOpenChange(false);
  }
  function openSession(id: string) {
    finishDraft();
    router.push(`/work-zone/${id}`);
  }
  const closeDialog = () => {
    if (submitting.current && !reviewing.current) return;
    intent?.discard();
    if (checkout || request?.launch.settled) finishDraft();
    else onOpenChange(false);
  };
  /** A folder of a project created from here (plan 20): chosen, the prompt focused, the typed text kept. */
  function chooseFolder(id: string) {
    awaitingFolder.current = id;
    prefilled.current = true;
    setFolderId(id);
    promptRef.current?.focus();
  }
  function pickModel(r: RuntimeId, m: { id: string } | null) {
    restoreModel.current = false;
    setRuntime(r);
    setModel(m?.id ?? "default");
    setEffort("default");
  }

  // § 1.8: no folder at all. The case comes from the viewer's rights, the devices that can take a project and their own
  // desktop device (the API decided each list).
  const empty = projects.isSuccess && available.length === 0;
  const canCreate = workProjects.data?.viewerCan.create ?? false;
  const targets = useCreationTargets(open && empty && canCreate);
  const teamNames = useMemo(
    () => Object.fromEntries((workProjects.data?.teamProjects ?? []).map((t) => [t.id, t.parent.name])),
    [workProjects.data],
  );
  const emptyNode = !empty ? null : workProjects.isPending || (canCreate && targets.isPending) ? (
    <EmptyLoading />
  ) : (
    <div className="grid gap-3">
      <NoFolderState
        case={noFolderCaseFor({
          canCreate,
          targets: targets.data?.devices.length ?? 0,
          devices: deviceList,
          meId,
        })}
        canPair={canPair}
        onNavigate={closeDialog}
        onProjectCreated={chooseFolder}
      />
      {meId && !chatLaunch ? (
        <Button
          type="button"
          variant="outline"
          data-testid="empty-snapshot"
          className="min-h-11"
          onClick={() => setSnapshot(true)}
        >
          Local folder on a server
        </Button>
      ) : null}
    </div>
  );

  const chipError = (b: string | null) => (b && project ? b : null);
  const chips = projects.isPending ? (
    <ChipsLoading />
  ) : projects.isError ? (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3 text-[13px] text-muted-foreground"
    >
      Couldn't load your folders.
      <Button type="button" size="sm" variant="outline" onClick={() => projects.refetch()} className={TOUCH}>
        Try again
      </Button>
    </div>
  ) : (
    <SummaryChips
      folder={{
        scratch: chatLaunch ? undefined : scratch.data,
        folders: available,
        devices: deviceList,
        meId,
        selectedId: folderId,
        onSelect: selectFolder,
        onSnapshot: meId && !chatLaunch ? () => setSnapshot(true) : undefined,
        worktree,
        onWorktreeChange: setWorktree,
        canCreate,
        teamNames,
        error: project && !isStartable(project) ? blocker : null,
        onProjectCreated: chooseFolder,
      }}
      where={
        project
          ? {
              folder: project,
              folders: available,
              devices: deviceList,
              meId,
              onSelect: selectFolder,
              onSnapshot: meId && !chatLaunch ? () => setSnapshot(true) : undefined,
              error: project.deviceOnline ? hostError : chipError(blocker),
            }
          : null
      }
      mode={{ options, value: mode, onSelect: setPicked, note: modeNote }}
      model={{
        groups,
        runtime,
        model,
        effort,
        onPickModel: pickModel,
        onPickEffort: setEffort,
        error: project && isStartable(project) && !agentReady ? blocker : null,
      }}
    />
  );

  if (open && snapshot && me.data)
    return (
      <FolderSnapshotDialog
        ownerId={me.data.user.id}
        organizationId={me.data.organization.id}
        key={me.data.organization.id + me.data.user.id}
        onClose={() => setSnapshot(false)}
        onStart={(id) => {
          setSnapshot(false);
          onOpenChange(false);
          router.push(`/work-zone/${id}`);
        }}
      />
    );
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else closeDialog();
      }}
    >
      <DialogContent
        data-testid="new-session-dialog"
        initialFocus={empty || request ? true : promptRef}
        className={cn(
          "sm:max-w-[44rem] sm:max-h-[min(44rem,calc(100dvh-4rem))] max-sm:max-h-[calc(100dvh-0.75rem)]",
          !empty && !checkout && !request && "max-sm:h-[calc(100dvh-0.75rem)]",
          (checkout || request) && "motion-reduce:transition-none",
        )}
      >
        {request ? (
          <AdmissionRequest
            key={request.launch.operationId}
            attempt={request}
            openSession={openSession}
            dismiss={(done) => {
              if (done) {
                request.launch.forget();
                finishDraft();
              } else closeDialog();
            }}
          />
        ) : review && chatLaunch && choice ? (
          <LaunchReviewPanel
            key={review.operationId}
            edit={() => intent?.edit()}
            refresh={(text) => void onSubmit(undefined, undefined, text)}
            choice={choice}
            review={review}
            label={chatLaunch.label}
            busy={starting}
            problem={error}
            back={() => {
              intent?.discard();
              restorePrompt.current = true;
              setReview(null);
              setError(null);
            }}
            confirm={() => void onSubmit(undefined, review)}
          />
        ) : checkout ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-lg font-semibold">Choose how to continue</DialogTitle>
              <DialogDescription className="sr-only">
                Your session has already been created.
              </DialogDescription>
            </DialogHeader>
            <div className="scrollbar-thin min-h-0 overflow-y-auto px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
              {viewer && checkout.viewer === viewer ? (
                <InitialCheckoutChoice
                  id={checkout.id}
                  onOpen={() => openSession(checkout.id)}
                  onCancel={() => {
                    restorePrompt.current = true;
                    setCheckout(null);
                  }}
                />
              ) : (
                <p role="alert">This checkout choice is no longer available.</p>
              )}
            </div>
          </>
        ) : (
          <NewSessionView
            chatLabel={chatLaunch?.label}
            formRef={formRef}
            onSubmit={onSubmit}
            onKeyDown={onFormKeyDown}
            prompt={
              <PromptBox
                value={prompt}
                onChange={setPrompt}
                textareaRef={promptRef}
                dictation={dictation}
                attach={limits ? { max: WORK_PROMPT_MAX_ATTACHMENTS } : null}
                tray={tray}
                refusalOf={(item) => refusals.get(item.localId) ?? null}
                onAddFiles={tray.add}
              />
            }
            chips={chips}
            visibility={
              chatLaunch ? (
                project && device && meId ? (
                  <ChatLaunchReaders
                    ai={chatLaunch.source.kind === "ai_chat"}
                    key={project.id}
                    projectId={project.id}
                    viewerId={meId}
                    hostId={device.ownerUserId}
                    host={device.ownerName ?? "Device owner"}
                    people={people}
                    onChange={setPeople}
                  />
                ) : null
              ) : project?.kind === "scratch" ? (
                <p className="text-xs text-muted-foreground">
                  Only you · Temporary folder kept for {scratch.data?.days} days
                </p>
              ) : project && audience ? (
                <NewSessionVisibilityLine project={project} value={audience} onChange={setAudience} />
              ) : null
            }
            account={<AccountProblemLine runtime={runtime} source={pool?.[runtime]} />}
            empty={emptyNode}
            status={blocker}
            ready={project ? readyStatusText(where, agent) : null}
            error={error}
            canSubmit={canSubmit}
            pending={starting || startWhenReady}
            onCancel={closeDialog}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
