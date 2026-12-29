"use client";

import { WORK_PROJECT_LIMITS, type WorkProjectCreationTargets, type WorkProjectParent } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { CircleAlert, UserRound } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { KindIcon } from "@/components/organization/unit-meta";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { useThisDeviceId } from "@/lib/desktop";
import { useCan } from "@/lib/permissions";
import {
  forgetDeviceFolders,
  refreshAfterCreation,
  useCreateWorkProject,
  useCreationTargets,
  useWorkProjectCreation,
} from "@/lib/work-project-creation-queries";
import {
  useCreateWorkProject as useCreateProjectWithoutFolder,
  useWorkProjectParents,
} from "@/lib/work-project-queries";
import { projectHref } from "@/lib/work-zone-routes";
import { useWorkZone } from "../work-zone-context";
import { CreatedPanel } from "./new-project/created-panel";
import { CreationPreview } from "./new-project/creation-preview";
import { CreationProgress } from "./new-project/creation-progress";
import { FolderChoice } from "./new-project/folder-choice";
import { GitUrlDisclosure, gitTogglePatch } from "./new-project/git-url-disclosure";
import {
  buildCreationRequest,
  type ChosenFolder,
  type CloneUrlFieldError,
  CREATION_FAILED,
  type CreatedView,
  type CreationErrorContext,
  chosenTeam,
  cloneUnsupportedHint,
  cloneUrlFieldError,
  createdView,
  creationErrorCode,
  creationErrorPatch,
  creationErrorText,
  defaultWhere,
  deviceCanClone,
  deviceFolders,
  FOLDER_MISSING,
  NAME_MISSING,
  NAME_NO_SLUG,
  nameAfterFolder,
  nameAfterUrlBlur,
  nameFieldError,
  ownDeviceReady,
  ownTeam,
  PERSONAL_LABEL,
  PERSONAL_PARENT,
  type ProgressPhase,
  readNewProjectPrefs,
  validCloneUrl,
  whereRows,
  writeNewProjectPrefs,
} from "./new-project/model";
import { NoWhere, WhereList } from "./new-project/where-list";
import { trailText } from "./project-labels";

export const NEW_PROJECT_COPY = {
  title: "New project",
  description: "A shared folder for your team. Everyone in the team can see and steer its sessions.",
  /** ADR-0106. */
  personalDescription:
    "A private folder on one of your computers. Only you can see its sessions until you share it.",
  personalHint: "Only you",
  name: "Name",
  placeholder: "e.g. Spring campaign",
  team: "Team",
  where: "Where",
  submit: "Create project",
  creating: "Creating…",
  nameMissing: NAME_MISSING,
  nameNoSlug: NAME_NO_SLUG,
  /** "Create without a folder" (U-4) keeps today's toast and opens the project's Settings tab. */
  created: (name: string) => `${name} created`,
  ready: (name: string) => `${name} is ready`,
  failed: CREATION_FAILED,
  /** The toast when a creation the person closed the dialog on failed (U-8); the error sentence is its description. */
  failedNamed: (name: string) => `Couldn't create ${name}`,
  targetsFailed: "Couldn't load the computers that can create projects. Close and try again.",
} as const;

/** The unit a project sits under, as the select shows it: "Engineering › Web" (the full path, never ambiguous). */
export const parentLabel = (p: Pick<WorkProjectParent, "name" | "trail">) =>
  p.trail.length > 0 ? `${trailText(p.trail)} › ${p.name}` : p.name;

/**
 * The unit the dialog creates under: the person's own choice, else `defaultParentId` when it is one of the units the API
 * says they may create in (07.10-05, R6: a section "+" preselects its unit; anything else is ignored, never forced),
 * else their own team (07.22 R7: the deepest unit they are a member of), else the first of them.
 */
export function chosenParent<
  P extends { id: string; viewerIsMember?: boolean | undefined; trail?: readonly string[] },
>(parents: readonly P[], parentId: string | null, defaultParentId?: string): P | null {
  return (
    parents.find((p) => p.id === parentId) ??
    parents.find((p) => p.id === defaultParentId) ??
    ownTeam(parents)
  );
}

/** What the person has typed and chosen; the dialog resolves the team and device from it with the API's lists. */
export type NewProjectDraft = {
  name: string;
  /** The person typed in Name (a Git URL never overwrites it then). */
  nameTyped: boolean;
  parentId: string | null;
  deviceId: string | null;
  gitOpen: boolean;
  url: string;
  /** ADR-0128: use a folder that already exists on the chosen computer instead of creating one (the default). */
  existing: boolean;
  folder: ChosenFolder | null;
  folderError?: string | undefined;
  nameError?: string | undefined;
  /** A server refusal of the team (no longer allowed there, UI-SPEC § 2.5). */
  teamError?: string | undefined;
  urlError?: CloneUrlFieldError | undefined;
};

/** What the footer's live line shows while a creation runs (UI-SPEC § 2.4). */
export type CreationProgressState = {
  phase: ProgressPhase;
  where: string;
  host: string | null;
  startedAt: number;
};

export const EMPTY_DRAFT: NewProjectDraft = {
  name: "",
  nameTyped: false,
  parentId: null,
  deviceId: null,
  gitOpen: false,
  url: "",
  existing: false,
  folder: null,
};

/** The chosen folder, only while Where is the computer it was chosen on. */
const folderOn = (draft: NewProjectDraft, deviceId: string | null) =>
  draft.deviceId === deviceId ? draft.folder : null;

/** The Where label: not a `<label>` (a radio group has no single control), the same look. */
const FIELD_LABEL = "font-medium text-[13px] leading-none text-foreground";

/**
 * The New project form (UI-SPEC § 2.1-2.3): Name, Team and Where, the live "Creates «Team / slug» on device" line, and
 * the footer. Presentational: the dialog owns the draft and the calls, so every state renders on its own.
 */
export function NewProjectForm({
  parents,
  parentsLoading,
  parent,
  personal = false,
  targets,
  targetsLoading,
  targetsFailed = false,
  deviceId,
  thisDeviceId = null,
  draft,
  onDraftChange,
  canManageWorkZone,
  pending,
  progress,
  formError,
  onSubmit,
  onCancel,
  onCreateWithoutFolder,
  creatingWithoutFolder,
}: {
  parents: readonly WorkProjectParent[];
  parentsLoading: boolean;
  /** The resolved team (`chosenTeam`); null with `personal`. */
  parent: WorkProjectParent | null;
  /** ADR-0106: a personal project (Team = Personal): only the viewer's own devices. */
  personal?: boolean;
  targets: WorkProjectCreationTargets | undefined;
  targetsLoading: boolean;
  targetsFailed?: boolean;
  /** The resolved device (`draft.deviceId` when listed, else `defaultWhere`). */
  deviceId: string | null;
  /** The computer the desktop app runs on. */
  thisDeviceId?: string | null;
  draft: NewProjectDraft;
  onDraftChange: (patch: Partial<NewProjectDraft>) => void;
  canManageWorkZone: boolean;
  pending: boolean;
  /** The live line while creating; without it a pending form shows only the button's "Creating…". */
  progress?: CreationProgressState | undefined;
  formError: string | undefined;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
  onCreateWithoutFolder: () => void;
  creatingWithoutFolder: boolean;
}) {
  const rows = whereRows(targets?.devices ?? [], { personal, thisDeviceId });
  const where = rows.find((r) => r.deviceId === deviceId && !r.disabled) ?? null;
  const busy = pending || creatingWithoutFolder;
  const team = personal ? PERSONAL_LABEL : (parent?.name ?? null);
  const hosts = targets?.cloneHosts ?? [];
  // A computer whose Git can't copy (`projectCreate.clone` false) never gets the disclosure, nor a "Copies…" preview.
  const canClone = deviceCanClone(targets?.devices ?? [], deviceId);
  const folders = where ? deviceFolders(targets?.devices ?? [], deviceId) : "no";
  const existing = draft.existing && folders === "yes";
  const folder = folderOn(draft, deviceId);
  const gitOpen = draft.gitOpen && canClone && !existing;
  const clone = gitOpen ? validCloneUrl(draft.url, hosts) : null;
  const preview =
    team && where && (!existing || folder) ? (
      <CreationPreview
        team={team}
        name={draft.name.trim() || clone?.repoName || ""}
        where={where.deviceName}
        mine={false}
        repo={clone?.ownerRepo}
        existing={existing ? folder?.name : undefined}
      />
    ) : null;
  // No site allowed (members can only create empty projects) or no computer to copy onto: no disclosure. A chosen
  // computer that can't copy says why instead (its Git needs updating; never a path or a version).
  const git =
    hosts.length === 0 || !where || existing ? null : !canClone ? (
      <p data-testid="new-project-git-unsupported" className="text-[12px] text-muted-foreground">
        {cloneUnsupportedHint(where.deviceName)}
      </p>
    ) : (
      <GitUrlDisclosure
        open={draft.gitOpen}
        url={draft.url}
        hosts={hosts}
        error={draft.urlError?.text}
        errorKind={draft.urlError?.kind}
        canManageWorkZone={canManageWorkZone}
        disabled={busy}
        onToggle={() => onDraftChange(gitTogglePatch(draft.gitOpen))}
        onUrlChange={(url) => onDraftChange({ url, urlError: undefined })}
        onUrlBlur={() =>
          onDraftChange({
            urlError: cloneUrlFieldError(draft.url, hosts) ?? undefined,
            name: nameAfterUrlBlur(draft.name, draft.nameTyped, draft.url, hosts),
          })
        }
      />
    );

  return (
    <form onSubmit={onSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
      <DialogBody className="grid gap-5">
        <FormField id="project-name" label={NEW_PROJECT_COPY.name} error={draft.nameError}>
          <Input
            id="project-name"
            autoFocus
            autoComplete="off"
            placeholder={NEW_PROJECT_COPY.placeholder}
            value={draft.name}
            maxLength={WORK_PROJECT_LIMITS.nameMax}
            disabled={busy}
            onChange={(e) =>
              onDraftChange({ name: e.target.value, nameTyped: e.target.value !== "", nameError: undefined })
            }
            aria-invalid={!!draft.nameError}
            aria-describedby={describedBy("project-name", draft.nameError)}
            className="max-sm:h-11 max-sm:text-base"
          />
        </FormField>
        <FormField id="project-parent" label={NEW_PROJECT_COPY.team} error={draft.teamError}>
          <ParentSelect
            id="project-parent"
            parents={parents}
            value={personal ? PERSONAL_PARENT : (parent?.id ?? null)}
            personal
            loading={parentsLoading}
            disabled={busy}
            invalid={!!draft.teamError}
            onChange={(parentId) => onDraftChange({ parentId, teamError: undefined })}
          />
        </FormField>
        <div className="grid gap-2">
          <p data-slot="label" id="new-project-where-label" className={FIELD_LABEL}>
            {NEW_PROJECT_COPY.where}
          </p>
          {targetsLoading ? (
            <div aria-busy="true" className="grid gap-px overflow-hidden rounded-lg border bg-card">
              <span className="sr-only">Loading</span>
              {[0, 1].map((i) => (
                <div key={i} className="flex items-center gap-3 px-3 py-3">
                  <Skeleton className="size-4 rounded-sm" />
                  <Skeleton className="h-3.5 w-40" />
                </div>
              ))}
            </div>
          ) : targetsFailed ? (
            <p role="alert" className="text-[13px] text-destructive">
              {NEW_PROJECT_COPY.targetsFailed}
            </p>
          ) : rows.length > 0 ? (
            <WhereList
              rows={rows}
              value={deviceId}
              disabled={busy}
              // A folder belongs to the computer it was chosen on.
              onChange={(id) =>
                onDraftChange({
                  deviceId: id,
                  ...(id === deviceId ? {} : { folder: null, folderError: undefined }),
                })
              }
            />
          ) : (
            <NoWhere
              personal={personal}
              canManageWorkZone={canManageWorkZone}
              canCreateWithoutFolder={!personal && parent?.viewerCanManage === true}
              onCreateWithoutFolder={onCreateWithoutFolder}
              creating={creatingWithoutFolder}
              disabled={busy}
            />
          )}
        </div>
        {where && folders !== "no" ? (
          <FolderChoice
            // Another computer starts over: its folders are its own.
            key={where.deviceId}
            deviceId={where.deviceId}
            device={where.deviceName}
            supported={folders === "yes"}
            existing={existing}
            folder={folder}
            error={draft.folderError}
            disabled={busy}
            onExistingChange={(on) =>
              onDraftChange({ existing: on, folderError: undefined, deviceId: where.deviceId })
            }
            onFolderChange={(folder) =>
              onDraftChange({
                // The folder is that computer's: Where stays on it, also when the default would move.
                deviceId: where.deviceId,
                folder,
                folderError: undefined,
                ...(folder
                  ? { name: nameAfterFolder(draft.name, draft.nameTyped, folder.name), nameError: undefined }
                  : {}),
              })
            }
            onError={(folderError) => onDraftChange({ folderError })}
          />
        ) : null}
        {gitOpen ? (
          <div className="grid gap-3">
            {git}
            {preview}
          </div>
        ) : preview || git ? (
          <div className="grid gap-3">
            {preview}
            {git}
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter className="max-sm:grid max-sm:grid-cols-[auto_1fr] max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {pending && progress ? (
          <CreationProgress
            phase={progress.phase}
            where={progress.where}
            host={progress.host}
            startedAt={progress.startedAt}
          />
        ) : formError ? (
          <p
            role="alert"
            data-testid="new-project-error"
            className="flex items-start gap-1.5 text-[13px] font-medium text-destructive max-sm:col-span-2 sm:mr-auto sm:self-center"
          >
            <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0">{formError}</span>
          </p>
        ) : null}
        <Button type="button" variant="outline" className="max-sm:h-11" onClick={onCancel}>
          {pending ? "Close" : "Cancel"}
        </Button>
        <Button
          type="submit"
          className="max-sm:h-11"
          disabled={busy || !team || !where}
          data-testid="new-project-submit"
        >
          {pending ? <Spinner /> : null}
          {pending ? NEW_PROJECT_COPY.creating : NEW_PROJECT_COPY.submit}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * `NewProjectDialog` (07.22 D-04…D-07, UI-SPEC § 2): a name, the team it belongs to and where its folder is created, from
 * the units and devices the API says the viewer may use. Create is one server call; the creation is then read until the
 * device reported the folder, with the live line in the footer (§ 2.4). A failure reads one fixed sentence under its
 * field or in the form (§ 2.5). Success shows the ready panel (§ 2.6), or, with `onCreated` (New session), closes and
 * hands the folder back. Closing mid-creation never cancels it: a toast reports the result (U-8).
 */
export function NewProjectDialog({
  open,
  onOpenChange,
  defaultParentId,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** The unit to preselect (the Work Zone sidebar's section "+", 07.10-05); ignored unless the viewer may create there. */
  defaultParentId?: string | undefined;
  /** The project is ready: its unit (null for a personal project), its first folder (`app.projects` id) and its name. */
  onCreated?: ((created: { unitId: string | null; folderId: string; name: string }) => void) | undefined;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const qc = useQueryClient();
  const workZone = useWorkZone();
  // The Work Zone shell (every /work-zone page) hosts New session; elsewhere (a team page) the project page offers it.
  const inWorkZone = /^\/work-zone(\/|$)/.test(pathname ?? "");
  const parents = useWorkProjectParents(open);
  const targets = useCreationTargets(open);
  const create = useCreateWorkProject();
  const createWithoutFolder = useCreateProjectWithoutFolder();
  const canManageWorkZone = useCan("work_zone.manage");
  const thisDeviceId = useThisDeviceId();
  const [draft, setDraft] = useState<NewProjectDraft>(EMPTY_DRAFT);
  const [stored] = useState(() => readNewProjectPrefs().deviceId ?? null);
  const [formError, setFormError] = useState<string | undefined>();
  const [creationId, setCreationId] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedView | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  // What the running creation was sent with: its sentences and panel never depend on lists that changed meanwhile.
  const [sent, setSent] = useState<
    (CreationErrorContext & { mine: boolean; startedAt: number; folder: string | null }) | null
  >(null);
  const creation = useWorkProjectCreation(creationId);
  const openRef = useRef(open);
  openRef.current = open;

  const list = parents.data ?? [];
  // While the units load, nothing is chosen yet (the default may still be a team).
  const choice =
    parents.isLoading || targets.isLoading
      ? null
      : chosenTeam(list, draft.parentId, defaultParentId, {
          ownReady: ownDeviceReady(targets.data?.devices ?? []),
        });
  const personal = choice === PERSONAL_PARENT;
  const parent = choice === PERSONAL_PARENT ? null : choice;
  const teamName = personal ? PERSONAL_LABEL : (parent?.name ?? "");
  const devices = targets.data?.devices ?? [];
  const rows = whereRows(devices, { personal, thisDeviceId });
  const deviceId = rows.some((r) => r.deviceId === draft.deviceId && !r.disabled)
    ? draft.deviceId
    : defaultWhere(devices, stored, { personal, thisDeviceId });
  const canClone = deviceCanClone(devices, deviceId);
  const pending = create.isPending || creationId !== null;

  const patch = (p: Partial<NewProjectDraft>) => {
    setDraft((d) => ({ ...d, ...p }));
    setFormError(undefined);
  };
  const reset = () => {
    setDraft(EMPTY_DRAFT);
    setFormError(undefined);
    setCreated(null);
    setSent(null);
  };
  const close = () => {
    onOpenChange(false);
    reset();
  };

  // After an error the focus goes to the first field with one, else to Create project (once it is enabled again).
  useEffect(() => {
    if (!focusId || pending) return;
    const el =
      document.getElementById(focusId) ?? document.querySelector<HTMLElement>(`[data-testid="${focusId}"]`);
    el?.focus();
    setFocusId(null);
  }, [focusId, pending]);

  const fail = (code: ReturnType<typeof creationErrorCode>, ctx: CreationErrorContext) => {
    const p = creationErrorPatch(code, { ...ctx, canManageWorkZone }, draft.gitOpen && canClone);
    setDraft((d) => ({
      ...d,
      nameError: p.nameError,
      teamError: p.teamError,
      urlError: p.urlError,
      folderError: p.folderError,
    }));
    setFormError(p.formError);
    if (p.folderError) forgetDeviceFolders(qc);
    if (openRef.current) {
      setFocusId(p.focus);
      return;
    }
    // Closed mid-creation (U-8): the toast reports it; the form keeps its values and the error for the next open.
    toast.error(NEW_PROJECT_COPY.failedNamed(ctx.name), { description: creationErrorText(code, ctx) });
  };

  // The creation settled: done shows the panel (or hands the folder to New session); failed re-enables the form.
  const settled = creation.data && creation.data.state !== "pending" ? creation.data : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per settled creation, keyed by its id and state
  useEffect(() => {
    if (!settled) return;
    setCreationId(null);
    const ctx = sent ?? {
      device: "",
      team: "",
      name: settled.name,
      host: settled.cloneHost,
      mine: false,
      startedAt: 0,
      folder: null,
    };
    const view = createdView(settled, {
      team: ctx.team,
      device: ctx.device,
      mine: ctx.mine,
      folder: ctx.folder,
    });
    if (view) {
      const { unitId, folderId, name } = view;
      refreshAfterCreation(qc);
      if (onCreated || !openRef.current) {
        toast.success(
          NEW_PROJECT_COPY.ready(name),
          unitId
            ? { action: { label: "Open project", onClick: () => router.push(projectHref(unitId)) } }
            : inWorkZone
              ? { action: { label: "Start a session", onClick: () => workZone.openNewSession(folderId) } }
              : undefined,
        );
        reset();
        if (onCreated) {
          onOpenChange(false);
          onCreated({ unitId, folderId, name });
        }
        return;
      }
      setCreated(view);
      return;
    }
    fail(settled.error, { ...ctx, host: settled.cloneHost ?? ctx.host });
  }, [settled?.id, settled?.state]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending || (!parent && !personal) || !deviceId) return;
    const hosts = targets.data?.cloneHosts ?? [];
    const existing = draft.existing && deviceFolders(devices, deviceId) === "yes";
    const folder = existing ? folderOn(draft, deviceId) : null;
    const gitOpen = draft.gitOpen && canClone && !existing;
    const request = buildCreationRequest({
      name: draft.name,
      parentId: parent?.id ?? null,
      deviceId,
      gitOpen,
      url: draft.url,
      hosts,
      folder: folder?.id,
    });
    const nameError = nameFieldError(request.name) ?? undefined;
    const urlError = gitOpen ? (cloneUrlFieldError(draft.url, hosts) ?? undefined) : undefined;
    const folderError = existing && !folder ? FOLDER_MISSING : undefined;
    if (nameError || urlError || folderError) {
      setDraft((d) => ({ ...d, nameError, urlError, folderError }));
      document
        .getElementById(nameError ? "project-name" : urlError ? "project-git-url" : "project-folder-choose")
        ?.focus();
      return;
    }
    const where = rows.find((r) => r.deviceId === deviceId);
    const clone = gitOpen ? validCloneUrl(draft.url, hosts) : null;
    const ctx = {
      device: where?.deviceName ?? "",
      team: teamName,
      name: request.name,
      host: clone ? new URL(clone.url).hostname : null,
      // ADR-0106: with several computers "your computer" is ambiguous: the device is always named.
      mine: false,
      startedAt: Date.now(),
      folder: folder?.name ?? null,
    };
    setSent(ctx);
    setDraft((d) => ({
      ...d,
      nameError: undefined,
      teamError: undefined,
      urlError: undefined,
      folderError: undefined,
    }));
    setFormError(undefined);
    create.mutate(request, {
      onSuccess: (started) => {
        writeNewProjectPrefs({ deviceId });
        setCreationId(started.id);
      },
      onError: (err) => fail(creationErrorCode(err), ctx),
    });
  };

  const submitWithoutFolder = () => {
    if (!parent) return;
    const trimmed = draft.name.trim();
    const nameError = nameFieldError(trimmed) ?? undefined;
    if (nameError) {
      setDraft((d) => ({ ...d, nameError }));
      document.getElementById("project-name")?.focus();
      return;
    }
    createWithoutFolder.mutate(
      { name: trimmed, parentId: parent.id },
      {
        onSuccess: (project) => {
          toast.success(NEW_PROJECT_COPY.created(project.name));
          reset();
          onOpenChange(false);
          router.push(projectHref(project.id, "settings"));
        },
        onError: (err) => {
          if (isApiError(err, 409)) {
            setDraft((d) => ({ ...d, nameError: `${parent.name} already has a unit named ${trimmed}.` }));
            return;
          }
          setFormError(NEW_PROJECT_COPY.failed);
        },
      },
    );
  };

  const progress: CreationProgressState | undefined = sent
    ? {
        phase:
          creationId === null
            ? "saving"
            : creation.data?.phase === "cloning"
              ? "cloning"
              : sent.folder
                ? "adding"
                : "creating",
        where: sent.mine ? "your computer" : sent.device,
        host: sent.host,
        startedAt: sent.startedAt,
      }
    : undefined;

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        // Closing mid-creation keeps it running: the toast reports the result (U-8).
        if (!o && !pending) reset();
      }}
    >
      <DialogContent
        data-testid="new-project-dialog"
        className="max-sm:max-h-[calc(100dvh-0.75rem)] sm:max-w-lg"
      >
        {created ? (
          <CreatedPanel
            created={created}
            Title={DialogTitle}
            Description={DialogDescription}
            onOpenProject={
              created.unitId
                ? () => {
                    close();
                    router.push(projectHref(created.unitId!));
                  }
                : undefined
            }
            onShare={
              !created.unitId && inWorkZone
                ? () => {
                    close();
                    workZone.openShareFolder(created.folderId);
                  }
                : undefined
            }
            onStartSession={() => {
              close();
              if (inWorkZone || !created.unitId) {
                if (inWorkZone) workZone.openNewSession(created.folderId);
                else router.push("/work-zone");
              } else router.push(projectHref(created.unitId));
            }}
          />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{NEW_PROJECT_COPY.title}</DialogTitle>
              <DialogDescription>
                {personal ? NEW_PROJECT_COPY.personalDescription : NEW_PROJECT_COPY.description}
              </DialogDescription>
            </DialogHeader>
            <NewProjectForm
              parents={list}
              parentsLoading={parents.isLoading}
              parent={parent}
              personal={personal}
              targets={targets.data}
              targetsLoading={targets.isLoading}
              targetsFailed={targets.isError}
              deviceId={deviceId}
              thisDeviceId={thisDeviceId}
              draft={draft}
              onDraftChange={patch}
              canManageWorkZone={canManageWorkZone}
              pending={pending}
              progress={progress}
              formError={formError}
              onSubmit={submit}
              onCancel={() => onOpenChange(false)}
              onCreateWithoutFolder={submitWithoutFolder}
              creatingWithoutFolder={createWithoutFolder.isPending}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The Team select (the `ChannelUnitSelect` markup): `KindIcon` + name + trail, teams and departments only. */
export function ParentSelect({
  id,
  testId = "new-project-parent",
  parents,
  value,
  personal = false,
  loading,
  disabled = false,
  invalid = false,
  onChange,
}: {
  id: string;
  testId?: string;
  parents: readonly WorkProjectParent[];
  value: string | null;
  /** ADR-0106: offer "Personal" (`PERSONAL_PARENT`) first: a project only the viewer sees, on their own devices. */
  personal?: boolean;
  loading: boolean;
  disabled?: boolean;
  /** A server error sits under the field (`project-parent-error`, FormField). */
  invalid?: boolean;
  onChange: (id: string) => void;
}) {
  const items = [
    ...(personal ? [{ value: PERSONAL_PARENT, label: PERSONAL_LABEL }] : []),
    ...parents.map((p) => ({ value: p.id, label: parentLabel(p) })),
  ];
  return (
    <Select items={items} value={value} onValueChange={(v) => (v ? onChange(String(v)) : undefined)}>
      <SelectTrigger
        id={id}
        data-testid={testId}
        aria-label={NEW_PROJECT_COPY.team}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy(id, invalid ? "error" : undefined)}
        placeholder={loading ? "Loading…" : "Choose a team or department"}
        disabled={disabled || loading || items.length === 0}
        className="max-sm:h-11"
      />
      <SelectContent className="max-h-72 overflow-y-auto">
        {personal ? (
          <SelectItem
            value={PERSONAL_PARENT}
            data-testid="new-project-parent-personal"
            className="max-md:min-h-11"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden
                className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
              >
                <UserRound className="size-3.5" />
              </span>
              <span className="grid min-w-0">
                <span className="truncate">{PERSONAL_LABEL}</span>
                <span className="truncate text-muted-foreground text-xs">
                  {NEW_PROJECT_COPY.personalHint}
                </span>
              </span>
            </span>
          </SelectItem>
        ) : null}
        {parents.map((p) => (
          <SelectItem
            key={p.id}
            value={p.id}
            data-testid="new-project-parent-option"
            className="max-md:min-h-11"
          >
            <span className="flex min-w-0 items-center gap-2">
              <KindIcon kind={p.kind} size="sm" />
              <span className="grid min-w-0">
                <span className="truncate">{p.name}</span>
                {p.trail.length > 0 ? (
                  <span className="truncate text-muted-foreground text-xs">{trailText(p.trail)}</span>
                ) : null}
              </span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
