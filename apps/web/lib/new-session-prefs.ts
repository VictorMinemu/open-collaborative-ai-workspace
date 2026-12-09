import type { RuntimeId } from "@ocw/contracts";

/** The model and effort a viewer last started a session with on one agent (07.22 UI-SPEC R4, D-10). */
export type NewSessionModel = { model?: string; effort?: string };

/**
 * What the New session dialog opens on next time: the repository and the agent the viewer last started a session
 * with, and the model and effort they last chose per agent. A per-viewer convenience in this browser only (never
 * shared, never trusted: the dialog re-checks the repository against `GET /projects`, the agent against the device and
 * the model against the runtime-reported catalog). The permission mode the dialog opens on is the person's own server
 * preference (`GET /me/work-zone-preferences`, ADR-0050), which follows them across clients; nothing about modes is
 * stored in this browser.
 */
export type NewSessionPrefs = {
  projectId?: string;
  runtime?: RuntimeId;
  models?: Partial<Record<RuntimeId, NewSessionModel>>;
};

const KEY = "ocw.workZone.newSession";
const RUNTIME_IDS: readonly RuntimeId[] = ["claude-code", "codex"];
/** Longest id, model or effort value kept; anything longer is dropped as not ours. */
const MAX_LEN = 64;

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function shortString(v: unknown): string | undefined {
  return typeof v === "string" && v.length <= MAX_LEN ? v : undefined;
}

function parseModel(v: unknown): NewSessionModel | undefined {
  if (!isRecord(v)) return undefined;
  const out: NewSessionModel = {};
  const model = shortString(v.model);
  const effort = shortString(v.effort);
  if (model !== undefined) out.model = model;
  if (effort !== undefined) out.effort = effort;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseModels(v: unknown): NewSessionPrefs["models"] {
  if (!isRecord(v)) return undefined;
  const out: Partial<Record<RuntimeId, NewSessionModel>> = {};
  for (const runtime of RUNTIME_IDS) {
    const entry = parseModel(v[runtime]);
    if (entry) out[runtime] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function readNewSessionPrefs(storage: Storage | null = browserStorage()): NewSessionPrefs {
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return {};
    const v: unknown = JSON.parse(raw);
    if (!isRecord(v)) return {};
    const out: NewSessionPrefs = {};
    const projectId = shortString(v.projectId);
    if (projectId !== undefined) out.projectId = projectId;
    if (RUNTIME_IDS.includes(v.runtime as RuntimeId)) out.runtime = v.runtime as RuntimeId;
    const models = parseModels(v.models);
    if (models) out.models = models;
    return out;
  } catch {
    return {};
  }
}

function write(prefs: NewSessionPrefs, storage: Storage | null): void {
  try {
    storage?.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Private mode or blocked site data: the dialog falls back to its default choice.
  }
}

/** Saves the last repository and agent, keeping the models remembered per agent. */
export function saveNewSessionPrefs(
  prefs: Required<Pick<NewSessionPrefs, "projectId" | "runtime">>,
  storage: Storage | null = browserStorage(),
): void {
  const { models } = readNewSessionPrefs(storage);
  write({ projectId: prefs.projectId, runtime: prefs.runtime, ...(models ? { models } : {}) }, storage);
}

/**
 * Saves the model and effort last chosen on one agent, merged into what is stored: the other agent's entry, the
 * repository and the agent stay. An empty choice (the agent's defaults) forgets that agent's entry.
 */
export function saveNewSessionModel(
  runtime: RuntimeId,
  choice: NewSessionModel,
  storage: Storage | null = browserStorage(),
): void {
  const current = readNewSessionPrefs(storage);
  const models: Partial<Record<RuntimeId, NewSessionModel>> = { ...current.models };
  const entry = parseModel(choice);
  if (entry) models[runtime] = entry;
  else delete models[runtime];
  const { models: _old, ...rest } = current;
  write({ ...rest, ...(Object.keys(models).length > 0 ? { models } : {}) }, storage);
}
