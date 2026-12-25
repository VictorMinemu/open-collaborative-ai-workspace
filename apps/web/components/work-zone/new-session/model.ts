import {
  type CreateWorkSessionRequest,
  type Device,
  EFFORT_LABELS,
  type EffortControl,
  type ModelControl,
  PERMISSION_MODE_LABELS,
  type PermissionMode,
  type Project,
  type RuntimeControls,
  type RuntimeId,
  type ScratchBlock,
  WINDOWS_WRITER_UNAVAILABLE_MESSAGE,
} from "@ocw/contracts";
import type { NewSessionPrefs } from "@/lib/new-session-prefs";
import { uploadingText } from "@/lib/new-session-start";
import { type DraftAudience, draftInput } from "@/lib/session-visibility";
import { relativeTime } from "@/lib/utils";
import { controlReasonText, isShown, PERMISSION_MODES, RUNTIMES } from "../meta";
import type { NewSessionPreselect } from "../work-zone-context";

/**
 * The New session dialog's logic (07.22 D-10, D-11, D-12; UI-SPEC § 1.4, § 1.7, § 1.8), pure: no React, no fetching and
 * no access decision. `GET /projects`, `GET /devices` and the runtime controls are already the caller's lists as the API
 * decided them; these helpers arrange and word them, and the API still decides every start.
 *
 * A "folder" is one `Project` row (a repository on a device); the words on screen say folder (UI-SPEC § 8).
 */

export const RUNTIME_IDS = ["claude-code", "codex"] as const satisfies readonly RuntimeId[];

/** Before the device's controls load (or for a device with no catalog): the modes every runtime always had. */
const LEGACY_MODES: readonly PermissionMode[] = ["default", "acceptEdits", "plan"];

export type DeviceRef = Pick<Device, "id" | "ownerUserId" | "hostKind" | "lastSeenAt" | "platform">;
type FolderDevice = Pick<Project, "deviceId" | "deviceName">;

/** Only the selected host matters. Older devices can omit checkout reporting on any platform. */
export function writerBlocker(host: Pick<Device, "platform"> | null | undefined): string | null {
  return host?.platform === "win32" ? WINDOWS_WRITER_UNAVAILABLE_MESSAGE : null;
}

/** Local picker choices only, never cached or saved as project ids. The request carries only the device id. */
export function scratchChoices(block?: ScratchBlock): Project[] {
  return (block?.devices ?? [])
    .filter((d) => d.supported)
    .sort((a, b) => Number(b.online && !b.full) - Number(a.online && !a.full))
    .map((d) => ({
      kind: "scratch",
      id: "scratch:" + d.id,
      deviceId: d.id,
      deviceName: d.name,
      deviceOnline: d.online,
      name: "No project",
      available: true,
      git: false,
      gitRemote: null,
      defaultBranch: null,
      createdAt: new Date(0).toISOString(),
    }));
}

export function scratchBlocker(folder: Project | null, block?: ScratchBlock): string | null {
  if (folder?.kind !== "scratch") return null;
  if (block && block.live >= block.cap)
    return `You have ${block.cap} temporary sessions. Convert or archive one first.`;
  if (block?.devices.find((d) => d.id === folder.deviceId)?.full)
    return `${folder.deviceName} has no room for more temporary folders.`;
  return folder.deviceOnline ? null : `${folder.deviceName} is offline.`;
}

/** The folders of the same team project the viewer can open (a hidden project names none, D-14). */
function siblingsOf(folder: Project, folders: readonly Project[]): Project[] {
  if (folder.kind === "scratch") return folders.filter((p) => p.kind === "scratch");
  const tp = folder.teamProject;
  if (!tp || folder.teamProjectHidden) return [folder];
  return folders.filter((p) => !p.teamProjectHidden && p.teamProject?.id === tp.id);
}

/**
 * The Folder chip's label: the team project's name when the folder is its only folder ("Spring campaign"), else
 * "{project} / {folder}" ("Customer portal / web"); a personal folder (or one of a project the viewer can't open) by its
 * own name.
 */
export function folderChipLabel(folder: Project, folders: readonly Project[]): string {
  const tp = folder.teamProject;
  if (!tp || folder.teamProjectHidden) return folder.name;
  return siblingsOf(folder, folders).length > 1 ? `${tp.name} / ${folder.name}` : tp.name;
}

/**
 * "My computer" for the viewer's own desktop device when it is their only one, else the device's name (ADR-0106: with
 * several computers each is named, so a session started on another one says where it runs).
 */
export function deviceLabel(
  folder: FolderDevice,
  devices: readonly DeviceRef[],
  meId: string | undefined,
): string {
  const d = devices.find((x) => x.id === folder.deviceId);
  const mine = (x: DeviceRef) => !!meId && x.ownerUserId === meId && x.hostKind === "desktop";
  return d && mine(d) && devices.filter(mine).length === 1 ? "My computer" : folder.deviceName;
}

/** The Model chip's label: "{model} · {effort}"; the agent's name for the default model; no suffix for the default effort. */
export function modelChipLabel(runtime: RuntimeId, model: ModelControl | null, effort: string): string {
  if (!model) return RUNTIMES[runtime].label;
  return effort === "default"
    ? model.displayName
    : `${model.displayName} · ${EFFORT_LABELS[effort] ?? effort}`;
}

/** The four chips' labels, prefilled (UI-SPEC § 1.4, N2). Without a folder the chips say what they choose. */
export function chipSummary(s: {
  folder: Project | null;
  folders: readonly Project[];
  devices: readonly DeviceRef[];
  meId: string | undefined;
  mode: PermissionMode;
  runtime: RuntimeId;
  /** The chosen catalog row; null = the agent's default model. */
  model: ModelControl | null;
  effort: string;
}): { folder: string; where: string; mode: string; model: string } {
  return {
    folder: s.folder ? folderChipLabel(s.folder, s.folders) : "Folder",
    where: s.folder ? deviceLabel(s.folder, s.devices, s.meId) : "Where it runs",
    mode: PERMISSION_MODE_LABELS[s.mode],
    model: modelChipLabel(s.runtime, s.model, s.model ? s.effort : "default"),
  };
}

// ---------------------------------------------------------------- Where it runs

export type WhereOption = {
  /** The project's folder on that device: picking the row switches to it. */
  folderId: string;
  deviceId: string;
  label: string;
  online: boolean;
  lastSeenAt: string | null;
  kind: "server" | "computer";
  selected: boolean;
  reason?: string;
};

/**
 * The devices holding a folder of the chosen folder's team project, one row per device: the folder with the same name
 * there, else its first. Online first, then by label. A personal folder (or a project with one folder) has one row.
 */
export function whereOptions(
  folder: Project,
  folders: readonly Project[],
  devices: readonly DeviceRef[],
  meId: string | undefined,
): WhereOption[] {
  const byDevice = new Map<string, Project[]>();
  for (const p of siblingsOf(folder, folders))
    byDevice.set(p.deviceId, [...(byDevice.get(p.deviceId) ?? []), p]);
  const pick = (list: Project[]) =>
    list.find((p) => p.id === folder.id) ?? list.find((p) => p.name === folder.name) ?? list[0];
  const chosen = [...byDevice.values()].map(pick).filter((p): p is Project => !!p);
  if (!chosen.some((p) => p.id === folder.id)) chosen.push(folder);
  return chosen
    .map((p) => {
      const d = devices.find((x) => x.id === p.deviceId);
      const reason = writerBlocker(d);
      return {
        folderId: p.id,
        deviceId: p.deviceId,
        ...(reason ? { reason } : {}),
        label: deviceLabel(p, devices, meId),
        online: p.deviceOnline,
        lastSeenAt: d?.lastSeenAt ?? null,
        kind: d?.hostKind === "service" ? ("server" as const) : ("computer" as const),
        selected: p.id === folder.id,
      };
    })
    .sort(
      (a, b) =>
        Number(b.online) - Number(a.online) ||
        a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
    );
}

/** "Online" · "Offline · last seen 2 hours ago" · "Offline". */
export function whereCaption(
  o: Pick<WhereOption, "online" | "lastSeenAt">,
  now: number = Date.now(),
): string {
  if (o.online) return "Online";
  return o.lastSeenAt ? `Offline · last seen ${relativeTime(o.lastSeenAt, now)}` : "Offline";
}

/** Under the only row (U-2): the chip never looks disabled, it explains. */
export const whereSingleNote = (device: string) =>
  `This folder is only on ${device}. To run somewhere else, create the project there.`;

// ---------------------------------------------------------------- Model

export type RuntimeReadiness = {
  ready: boolean;
  note: string | null;
  tone: "muted" | "warning" | "destructive";
};

export type ModelGroup = {
  runtime: RuntimeId;
  label: string;
  vendor: string;
  /** `not-ready`: the readiness note, no rows. `no-catalog`: one Default row with the note. `loading`: no rows yet. */
  state: "ready" | "not-ready" | "no-catalog" | "loading";
  note: string | null;
  tone: RuntimeReadiness["tone"];
  models: ModelControl[];
  legacy: ModelControl[];
};

/** The models a picker may offer: available, shown (never `not_confirmed`). */
const pickable = (rc: RuntimeControls | undefined) =>
  (rc?.models ?? []).filter((m) => m.available && isShown(m));

/**
 * The Model surface's groups (§ 1.4, R6): Claude Code, then Codex, each with only the models that agent reported on the
 * chosen device, legacy rows apart. `readiness` comes from the dialog's `runtimeCardState` (install, sign-in, version,
 * account pool); a ready agent that kept a warning still lists its models with the note.
 */
export function modelGroups(s: {
  controls: Partial<Record<RuntimeId, RuntimeControls | undefined>>;
  readiness: Record<RuntimeId, RuntimeReadiness>;
  /** The chosen device's label, for the no-catalog note. */
  device: string;
}): ModelGroup[] {
  return RUNTIME_IDS.map((runtime) => {
    const meta = RUNTIMES[runtime];
    const base = { runtime, label: meta.label, vendor: meta.vendor, models: [], legacy: [] };
    const r = s.readiness[runtime];
    if (!r.ready) return { ...base, state: "not-ready", note: r.note, tone: r.tone };
    const rc = s.controls[runtime];
    if (!rc || rc.runtime !== runtime) return { ...base, state: "loading", note: r.note, tone: r.tone };
    if (!rc.catalog) {
      return {
        ...base,
        state: "no-catalog",
        note: `${s.device} hasn't listed its models yet. ${meta.label} picks one.`,
        tone: "muted",
      };
    }
    const models = pickable(rc);
    return {
      ...base,
      state: "ready",
      note: r.note,
      tone: r.tone,
      models: models.filter((m) => !m.legacy),
      legacy: models.filter((m) => m.legacy),
    };
  });
}

/** How hard to think: the efforts the chosen model lists (shown and available); none for the default model. */
export function effortOptions(model: ModelControl | null | undefined): EffortControl[] {
  return (model?.efforts ?? []).filter((e) => e.available && isShown(e));
}

/** A model with efforts keeps the surface open so How hard to think is in view; any other pick closes it. */
export function afterModelPick(model: ModelControl | null): { keepOpen: boolean } {
  return { keepOpen: effortOptions(model).length > 0 };
}

// ---------------------------------------------------------------- Permissions

export type ModeOption = {
  value: PermissionMode;
  label: string;
  hint: string;
  available: boolean;
  reason: string | null;
};

/**
 * The modes the device reports for the chosen agent, in `PERMISSION_MODE_ORDER` (the current dialog's rule): before
 * the controls load, the three every runtime had; a refused mode stays listed with its reason; Automatic is refused on a
 * model that does not support it. Never widens what the device and the organization offer.
 */
export function modeOptions(s: {
  controls: RuntimeControls | undefined;
  runtime: RuntimeId;
  model: ModelControl | undefined;
}): ModeOption[] {
  const rc = s.controls;
  const ctx = { runtime: s.runtime, modes: rc?.permissionModes ?? [] };
  return PERMISSION_MODES.flatMap(({ value, label, hint }) => {
    if (!rc)
      return LEGACY_MODES.includes(value) ? [{ value, label, hint, available: true, reason: null }] : [];
    const option = rc.permissionModes.find((m) => m.value === value);
    if (!option || !isShown(option)) return [];
    if (option.available && value === "auto" && s.model && !s.model.supportsAutoMode) {
      return [
        {
          value,
          label,
          hint,
          available: false,
          reason: `${s.model.displayName} does not support ${PERMISSION_MODE_LABELS.auto}`,
        },
      ];
    }
    return [
      {
        value,
        label,
        hint,
        available: option.available,
        reason: option.available ? null : controlReasonText(option, ctx),
      },
    ];
  });
}

/**
 * Which row gets focus for a key inside the Permissions surface (07.13.1.1.3 WR-02 applied to § 1.4): ↑/↓ move one,
 * Home/End jump, never wrapping; -1 = nothing focused yet. Enter and Space choose through the row's button, so arrowing
 * past Full access never selects it. Null for any other key.
 */
export function nextFocus(current: number, key: string, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : Math.min(count - 1, current + 1);
    case "ArrowUp":
      return current <= 0 ? 0 : current - 1;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- prefill

/**
 * The folder the dialog opens on (07.9 rule, 07.10-05 R5, kept): a folder of a project the viewer can't open is never
 * preselected. A folder id is kept when it is one the viewer may choose; a team project picks its first online folder,
 * else its first. Without a usable target, the folder of the last session when it is still listed and online; then the
 * first online folder, else the first. Never forced: the API decides.
 */
function preselectFolder(
  folders: readonly Project[],
  target: NewSessionPreselect | undefined,
  lastUsed: string | undefined,
): string | null {
  const startable = folders.filter((p) => !p.teamProjectHidden);
  const firstOf = (list: readonly Project[]) => list.find((p) => p.deviceOnline) ?? list[0];
  let chosen: Project | undefined;
  if (typeof target === "string") chosen = startable.find((p) => p.id === target);
  else if (target) chosen = firstOf(startable.filter((p) => p.teamProject?.id === target.teamProjectId));
  if (!chosen && lastUsed) chosen = startable.find((p) => p.id === lastUsed && p.deviceOnline);
  return (chosen ?? firstOf(startable))?.id ?? null;
}

/**
 * What the dialog opens on (§ 1.4 prefill order, R4): the folder (preselect, last used and online, first online,
 * first), the last agent, and that agent's remembered model and effort when the device lists them (`controls` = the
 * device's catalog for that agent; until it loads, the defaults).
 */
export function prefillFromPrefs(s: {
  folders: readonly Project[];
  target: NewSessionPreselect | undefined;
  prefs: NewSessionPrefs;
  controls?: RuntimeControls | undefined;
}): { folderId: string | null; runtime: RuntimeId; model: string; effort: string } {
  const runtime = s.prefs.runtime ?? "claude-code";
  const folderId = preselectFolder(s.folders, s.target, s.prefs.projectId);
  const remembered = s.prefs.models?.[runtime];
  const listed =
    s.controls?.runtime === runtime
      ? pickable(s.controls).find((m) => m.id === remembered?.model)
      : undefined;
  if (!listed) return { folderId, runtime, model: "default", effort: "default" };
  const effort = effortOptions(listed).some((e) => e.value === remembered?.effort)
    ? (remembered?.effort ?? "default")
    : "default";
  return { folderId, runtime, model: listed.id, effort };
}

// ---------------------------------------------------------------- footer and request

/**
 * Why Start session can't be pressed yet, in the § 1.7 order; null = ready. `device` is the chip's device label and
 * `agent` the agent's name. Never a silently disabled button.
 */
export function startBlockerText(s: {
  loading: boolean;
  folder: Pick<Project, "deviceOnline" | "teamProjectHidden"> | null;
  device: string;
  agent: string;
  agentReady: boolean;
  /** The device's controls for this agent are still loading: the start mode is not known yet (review WR-03). */
  controlsLoading?: boolean;
  /** Files uploading during Start (R2). */
  uploading?: number;
}): string | null {
  if (!s.folder) return s.loading ? "Loading your folders…" : "Choose a folder";
  if (s.folder.teamProjectHidden) return "Choose a folder";
  if (!s.folder.deviceOnline) return `${s.device} is offline`;
  if (!s.agentReady) return `${s.agent} isn't ready on ${s.device}`;
  if (s.controlsLoading) return `Loading ${s.agent}'s options on ${s.device}…`;
  if (s.uploading && s.uploading > 0) return uploadingText(s.uploading);
  return null;
}

/** The status line when nothing blocks Start. */
export const readyStatusText = (device: string, agent: string) => `Runs on ${device} with ${agent}`;

/**
 * Work in a separate copy (D-11): shown only for a Git folder (`git !== false`; absent on a folder outside Git, never
 * disabled), and on only when wanted there. The choice itself is kept for the next Git folder.
 */
export function separateCopy(
  folder: Pick<Project, "git"> | null,
  wanted: boolean,
): { shown: boolean; checked: boolean } {
  const shown = !!folder && folder.git !== false;
  return { shown, checked: shown && wanted };
}

export type NewSessionDraft = {
  folder: Pick<Project, "id" | "git" | "kind"> & Partial<Pick<Project, "deviceId">>;
  runtime: RuntimeId;
  mode: PermissionMode;
  /** False = the mode was lowered or not loaded, not chosen: the start is not recorded as the last used mode (D-03). */
  remember: boolean;
  /** Work in a separate copy, as wanted (applied only on a Git folder). */
  worktree: boolean;
  audience: DraftAudience | null;
  /** "default" or a catalog model id. */
  model: string;
  /** "default" or an effort value. */
  effort: string;
  prompt: string;
};

/**
 * The create request the dialog sends, copied field for field from the current dialog's `onSubmit` (T-07.22-16-02):
 * the API decides every field again. Plan 31's dialog imports this one; until then the old dialog keeps its copy.
 */
export function buildCreateRequest(d: NewSessionDraft): CreateWorkSessionRequest {
  const visibility = d.audience ? draftInput(d.audience) : null;
  const prompt = d.prompt.trim();
  const settings = {
    runtime: d.runtime,
    permissionMode: d.mode,
    // Only a mode the person chose becomes their last used one (D-03): not a lowered or unloaded preference.
    ...(d.remember ? {} : { rememberMode: false }),
  };
  const options = {
    ...(d.model !== "default" ? { model: d.model } : {}),
    ...(d.effort !== "default"
      ? { effort: d.effort as NonNullable<CreateWorkSessionRequest["effort"]> }
      : {}),
    ...(prompt ? { prompt } : {}),
  };
  if (d.folder.kind === "scratch") {
    if (!d.folder.deviceId) throw new Error("Choose a server");
    return { scratch: { deviceId: d.folder.deviceId }, ...settings, ...options };
  }
  return {
    projectId: d.folder.id,
    ...settings,
    worktree: separateCopy(d.folder, d.worktree).checked,
    ...(visibility ? { visibility } : {}),
    ...options,
  };
}

// ---------------------------------------------------------------- Folder search and the no-folder state

/** Lowercase without accents: "Café" matches "cafe". */
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The Folder surface's search: folder name, team project name and device label, accents and case ignored. */
export function filterFolders(
  folders: readonly Project[],
  query: string,
  labelOf: (p: Project) => string,
): Project[] {
  const q = fold(query.trim());
  if (!q) return [...folders];
  return folders.filter((p) =>
    [p.name, p.teamProject?.name ?? "", labelOf(p)].some((text) => fold(text).includes(q)),
  );
}

export const noFolderMatchText = (q: string) => `No folder matches “${q}”.`;

/** More folders than this and the Folder surface shows its search. */
export const FOLDER_SEARCH_MIN = 8;

export type NoFolderCase = "create" | "no-device" | "cannot-create";

/**
 * Which § 1.8 state the dialog shows with no folder: create a first project (some device can take one, or the viewer
 * has a desktop device of their own), no computer ready yet, or no right to create anywhere.
 */
export function noFolderCase(s: { canCreate: boolean; targets: number; ownDesktop: boolean }): NoFolderCase {
  if (!s.canCreate) return "cannot-create";
  return s.targets > 0 || s.ownDesktop ? "create" : "no-device";
}
