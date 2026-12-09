"use client";

import { WORK_PROJECT_LIMITS, type WorkProjectCreationTargets, type WorkProjectParent } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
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
import { useCan } from "@/lib/permissions";
import {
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
import { CreationPreview } from "./new-project/creation-preview";
import { GitUrlDisclosure, gitTogglePatch } from "./new-project/git-url-disclosure";
import {
  buildCreationRequest,
  type CloneUrlFieldError,
  cloneUrlFieldError,
  defaultWhere,
  NAME_MISSING,
  NAME_NO_SLUG,
  nameAfterUrlBlur,
  nameFieldError,
  ownTeam,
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
  failed: "Couldn't create the project. Try again.",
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
  nameError?: string | undefined;
  urlError?: CloneUrlFieldError | undefined;
};

export const EMPTY_DRAFT: NewProjectDraft = {
  name: "",
  nameTyped: false,
  parentId: null,
  deviceId: null,
  gitOpen: false,
  url: "",
};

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
  targets,
  targetsLoading,
  targetsFailed = false,
  deviceId,
  draft,
  onDraftChange,
  canManageWorkZone,
  pending,
  formError,
  onSubmit,
  onCancel,
  onCreateWithoutFolder,
  creatingWithoutFolder,
}: {
  parents: readonly WorkProjectParent[];
  parentsLoading: boolean;
  /** The resolved team (`chosenParent`). */
  parent: WorkProjectParent | null;
  targets: WorkProjectCreationTargets | undefined;
  targetsLoading: boolean;
  targetsFailed?: boolean;
  /** The resolved device (`draft.deviceId` when listed, else `defaultWhere`). */
  deviceId: string | null;
  draft: NewProjectDraft;
  onDraftChange: (patch: Partial<NewProjectDraft>) => void;
  canManageWorkZone: boolean;
  pending: boolean;
  formError: string | undefined;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
  onCreateWithoutFolder: () => void;
  creatingWithoutFolder: boolean;
}) {
  const rows = whereRows(targets?.devices ?? []);
  const where = rows.find((r) => r.deviceId === deviceId) ?? null;
  const busy = pending || creatingWithoutFolder;
  const hosts = targets?.cloneHosts ?? [];
  const clone = draft.gitOpen ? validCloneUrl(draft.url, hosts) : null;
  const preview =
    parent && where ? (
      <CreationPreview
        team={parent.name}
        name={draft.name.trim() || clone?.repoName || ""}
        where={where.deviceName}
        mine={where.kind === "mine"}
        repo={clone?.ownerRepo}
      />
    ) : null;
  // No site allowed (members can only create empty projects) or no computer to copy onto: no disclosure.
  const git =
    hosts.length > 0 && rows.length > 0 ? (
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
    ) : null;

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
        <FormField id="project-parent" label={NEW_PROJECT_COPY.team}>
          <ParentSelect
            id="project-parent"
            parents={parents}
            value={parent?.id ?? null}
            loading={parentsLoading}
            disabled={busy}
            onChange={(parentId) => onDraftChange({ parentId })}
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
              onChange={(id) => onDraftChange({ deviceId: id })}
            />
          ) : (
            <NoWhere
              canManageWorkZone={canManageWorkZone}
              canCreateWithoutFolder={parent?.viewerCanManage === true}
              onCreateWithoutFolder={onCreateWithoutFolder}
              creating={creatingWithoutFolder}
              disabled={busy}
            />
          )}
        </div>
        {draft.gitOpen ? (
          <div className="grid gap-3">
            {git}
            {preview}
          </div>
        ) : (
          <div className="grid gap-3">
            {preview}
            {git}
          </div>
        )}
      </DialogBody>
      <DialogFooter className="max-sm:grid max-sm:grid-cols-[auto_1fr] max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {formError ? (
          <p
            role="alert"
            data-testid="new-project-error"
            className="text-[13px] font-medium text-destructive max-sm:col-span-2 sm:mr-auto sm:self-center"
          >
            {formError}
          </p>
        ) : null}
        <Button type="button" variant="outline" className="max-sm:h-11" onClick={onCancel}>
          {pending ? "Close" : "Cancel"}
        </Button>
        <Button
          type="submit"
          className="max-sm:h-11"
          disabled={busy || !parent || !where}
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
 * device reported the folder, and `onCreated` gets the new project and folder (New session chooses it).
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
  /** The project is ready: its unit, its first folder (`app.projects` id) and its name. */
  onCreated?: ((created: { unitId: string; folderId: string; name: string }) => void) | undefined;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const parents = useWorkProjectParents(open);
  const targets = useCreationTargets(open);
  const create = useCreateWorkProject();
  const createWithoutFolder = useCreateProjectWithoutFolder();
  const canManageWorkZone = useCan("work_zone.manage");
  const [draft, setDraft] = useState<NewProjectDraft>(EMPTY_DRAFT);
  const [stored] = useState(() => readNewProjectPrefs().deviceId ?? null);
  const [formError, setFormError] = useState<string | undefined>();
  const [creationId, setCreationId] = useState<string | null>(null);
  const creation = useWorkProjectCreation(creationId);

  const list = parents.data ?? [];
  const parent = chosenParent(list, draft.parentId, defaultParentId);
  const devices = targets.data?.devices ?? [];
  const rows = whereRows(devices);
  const deviceId = rows.some((r) => r.deviceId === draft.deviceId && !r.disabled)
    ? draft.deviceId
    : defaultWhere(devices, stored);
  const pending = create.isPending || creationId !== null;

  const patch = (p: Partial<NewProjectDraft>) => {
    setDraft((d) => ({ ...d, ...p }));
    setFormError(undefined);
  };
  const reset = () => {
    setDraft(EMPTY_DRAFT);
    setFormError(undefined);
  };

  // The creation settled: done closes with the toast and hands the folder back; failed re-enables the form.
  const settled = creation.data && creation.data.state !== "pending" ? creation.data : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per settled creation, keyed by its id and state
  useEffect(() => {
    if (!settled) return;
    setCreationId(null);
    if (settled.state === "done" && settled.unitId && settled.folderId) {
      const { unitId, folderId, name } = settled;
      refreshAfterCreation(qc);
      toast.success(NEW_PROJECT_COPY.ready(name), {
        action: { label: "Open project", onClick: () => router.push(projectHref(unitId)) },
      });
      reset();
      onOpenChange(false);
      onCreated?.({ unitId, folderId, name });
      return;
    }
    setFormError(NEW_PROJECT_COPY.failed);
  }, [settled?.id, settled?.state]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending || !parent || !deviceId) return;
    const hosts = targets.data?.cloneHosts ?? [];
    const request = buildCreationRequest({
      name: draft.name,
      parentId: parent.id,
      deviceId,
      gitOpen: draft.gitOpen,
      url: draft.url,
      hosts,
    });
    const nameError = nameFieldError(request.name) ?? undefined;
    const urlError = draft.gitOpen ? (cloneUrlFieldError(draft.url, hosts) ?? undefined) : undefined;
    if (nameError || urlError) {
      setDraft((d) => ({ ...d, nameError, urlError }));
      document.getElementById(nameError ? "project-name" : "project-git-url")?.focus();
      return;
    }
    create.mutate(request, {
      onSuccess: (started) => {
        writeNewProjectPrefs({ deviceId });
        setCreationId(started.id);
      },
      onError: () => setFormError(NEW_PROJECT_COPY.failed),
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
        <DialogHeader>
          <DialogTitle>{NEW_PROJECT_COPY.title}</DialogTitle>
          <DialogDescription>{NEW_PROJECT_COPY.description}</DialogDescription>
        </DialogHeader>
        <NewProjectForm
          parents={list}
          parentsLoading={parents.isLoading}
          parent={parent}
          targets={targets.data}
          targetsLoading={targets.isLoading}
          targetsFailed={targets.isError}
          deviceId={deviceId}
          draft={draft}
          onDraftChange={patch}
          canManageWorkZone={canManageWorkZone}
          pending={pending}
          formError={formError}
          onSubmit={submit}
          onCancel={() => onOpenChange(false)}
          onCreateWithoutFolder={submitWithoutFolder}
          creatingWithoutFolder={createWithoutFolder.isPending}
        />
      </DialogContent>
    </Dialog>
  );
}

/** The Team select (the `ChannelUnitSelect` markup): `KindIcon` + name + trail, teams and departments only. */
export function ParentSelect({
  id,
  parents,
  value,
  loading,
  disabled = false,
  onChange,
}: {
  id: string;
  parents: readonly WorkProjectParent[];
  value: string | null;
  loading: boolean;
  disabled?: boolean;
  onChange: (id: string) => void;
}) {
  const items = parents.map((p) => ({ value: p.id, label: parentLabel(p) }));
  return (
    <Select items={items} value={value} onValueChange={(v) => (v ? onChange(String(v)) : undefined)}>
      <SelectTrigger
        id={id}
        data-testid="new-project-parent"
        aria-label={NEW_PROJECT_COPY.team}
        placeholder={loading ? "Loading…" : "Choose a team or department"}
        disabled={disabled || loading || parents.length === 0}
        className="max-sm:h-11"
      />
      <SelectContent className="max-h-72 overflow-y-auto">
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
