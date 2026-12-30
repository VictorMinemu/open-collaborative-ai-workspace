"use client";

import {
  EventTypes,
  type OpenWorkTerminalRequest,
  type Project,
  topic,
  WORK_TERMINAL_LIMITS,
  WORK_TERMINAL_REFUSAL_TEXT,
  type WorkSession,
  WorkTerminal,
  type WorkTerminalDevice,
  WorkTerminalList,
  type WorkTerminalRefusal,
  type WorkTerminalState,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, isApiError } from "./api";
import { signedInMe, useMe } from "./queries";
import { useRealtimeStatus, useTopic } from "./realtime";

/**
 * Terminals of the signed-in person, on their own computers (ADR-0203). The API decides who has them and says why one
 * cannot be opened; nothing here does more than show it.
 */

const LIST = ["wz", "terminals"] as const;
const PATH = "/api/v1/work-terminals";
const EMPTY: WorkTerminalList = { terminals: [], devices: [] };

/** An API without terminals, or a person without the Work Zone, has none: never an error on screen. */
async function readTerminals(signal?: AbortSignal): Promise<WorkTerminalList> {
  try {
    return await api.get(PATH, { schema: WorkTerminalList, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (isApiError(error, 403) || isApiError(error, 404)) return EMPTY;
    throw error;
  }
}

/** The list, live: mounted once, by the Work Zone shell. */
export function useWorkTerminalList() {
  const me = signedInMe(useMe({ enabled: false }));
  const qc = useQueryClient();
  const userId = me?.user.id ?? null;
  const orgId = me?.organization?.id ?? null;
  const key = [...LIST, orgId, userId];
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => readTerminals(signal),
    enabled: userId !== null,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: LIST });
  useTopic(
    userId ? topic("user", userId) : null,
    (frame) => {
      if (frame.type === EventTypes.workTerminalChanged) refresh();
    },
    undefined,
    refresh,
  );
  // A computer that came, went or changed may allow terminals now, or no longer.
  useTopic(
    orgId ? topic("org", orgId) : null,
    (frame) => {
      if (frame.type === EventTypes.deviceUpdated) refresh();
    },
    undefined,
    refresh,
  );
  const status = useRealtimeStatus();
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per change of the connection
  useEffect(() => {
    if (status === "open") refresh();
  }, [status]);
  return query;
}

export function useTerminalMutations() {
  const qc = useQueryClient();
  const settled = () => qc.invalidateQueries({ queryKey: LIST });
  const put = (terminal: WorkTerminal) =>
    qc.setQueriesData<WorkTerminalList>({ queryKey: LIST }, (old) =>
      old
        ? {
            ...old,
            terminals: old.terminals.some((t) => t.id === terminal.id)
              ? old.terminals.map((t) => (t.id === terminal.id ? terminal : t))
              : [...old.terminals, terminal],
          }
        : old,
    );
  const open = useMutation({
    mutationFn: (body: OpenWorkTerminalRequest) => api.post(PATH, { body, schema: WorkTerminal }),
    onSuccess: put,
    onSettled: settled,
  });
  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      api.patch(`${PATH}/${id}`, { body: { name }, schema: WorkTerminal }),
    onSuccess: put,
    onSettled: settled,
  });
  const restart = useMutation({
    mutationFn: ({ id, cols, rows }: { id: string; cols: number; rows: number }) =>
      api.post(`${PATH}/${id}/restart`, { body: { cols, rows }, schema: WorkTerminal }),
    onSuccess: put,
    onSettled: settled,
  });
  const close = useMutation({
    mutationFn: (id: string) => api.del(`${PATH}/${id}`),
    onSuccess: (_, id) =>
      qc.setQueriesData<WorkTerminalList>({ queryKey: LIST }, (old) =>
        old ? { ...old, terminals: old.terminals.filter((t) => t.id !== id) } : old,
      ),
    onSettled: settled,
  });
  return { open, rename, restart, close };
}

// ---- what the menus and rows say ----

/** Where a terminal can be opened: a folder of the person's own computer, or a session's copy of it. */
export interface TerminalPlace {
  projectId: string;
  sessionId?: string;
  /** Said only when there are several to choose from. */
  label: string;
  /** Why not now, in one sentence; null = it can. */
  reason: string | null;
}

/** These say nothing useful in a menu: the item is simply not there. */
const SILENT = new Set<WorkTerminalRefusal>(["off_policy", "denied", "shared_server"]);

function placeOn(devices: readonly WorkTerminalDevice[], deviceId: string): { reason: string | null } | null {
  const device = devices.find((d) => d.deviceId === deviceId);
  if (!device || (device.refusal && SILENT.has(device.refusal))) return null;
  return { reason: device.refusal ? WORK_TERMINAL_REFUSAL_TEXT[device.refusal] : null };
}

export function sessionPlace(
  devices: readonly WorkTerminalDevice[],
  session: { id: string; projectId: string; deviceId: string },
): TerminalPlace[] {
  const place = placeOn(devices, session.deviceId);
  return place ? [{ projectId: session.projectId, sessionId: session.id, label: "", ...place }] : [];
}

/** The folders behind a row: one of the person's own, or every one of their own in a team project. */
export function projectPlaces(
  devices: readonly WorkTerminalDevice[],
  projects: readonly Project[] | undefined,
  where: { projectId: string } | { teamProjectId: string },
): TerminalPlace[] {
  return (projects ?? [])
    .filter(
      (p) =>
        p.available &&
        ("projectId" in where ? p.id === where.projectId : p.teamProject?.id === where.teamProjectId),
    )
    .flatMap((p) => {
      const place = placeOn(devices, p.deviceId);
      return place ? [{ projectId: p.id, label: `${p.name} · ${p.deviceName}`, ...place }] : [];
    });
}

/** The row's one word. A program's name is never known here. */
export function terminalStateText(
  t: { state: WorkTerminalState; exitCode: number | null; busy: boolean },
  offline = false,
): string {
  if (t.state === "exited") return t.exitCode ? `Exited ${t.exitCode}` : "Exited";
  if (offline) return "Offline";
  if (t.state === "starting") return "Opening";
  return t.busy ? "Running" : "Ready";
}

export const terminalHref = (id: string) => `/work-zone/terminal/${id}`;
/** The page of `id` with others beside it. */
export const besideHref = (id: string, beside: readonly string[]) =>
  beside.length ? `${terminalHref(id)}?${beside.map((b) => `with=${b}`).join("&")}` : terminalHref(id);
const TERMINAL_PAGE = /^\/work-zone\/terminal\/([^/]+)$/u;
export const openTerminalOf = (pathname: string): string | null => TERMINAL_PAGE.exec(pathname)?.[1] ?? null;

export const clampSize = (cols: number, rows: number) => ({
  cols: Math.min(
    WORK_TERMINAL_LIMITS.maxCols,
    Math.max(WORK_TERMINAL_LIMITS.minCols, Math.floor(cols) || 80),
  ),
  rows: Math.min(
    WORK_TERMINAL_LIMITS.maxRows,
    Math.max(WORK_TERMINAL_LIMITS.minRows, Math.floor(rows) || 24),
  ),
});

type NearSession = Pick<WorkSession, "id" | "title" | "projectId" | "status" | "worktree">;
const WORKING = new Set<WorkSession["status"]>(["provisioning", "running", "waiting_approval"]);

/** Whether a session works now in the very folder the terminal is in: the project's own, or one session's copy. */
export function worksInFolder(
  terminal: Pick<WorkTerminal, "projectId" | "sessionId">,
  sessions: readonly NearSession[],
): boolean {
  const own = sessions.find((s) => s.id === terminal.sessionId);
  return sessions.some(
    (s) =>
      WORKING.has(s.status) &&
      (own?.worktree ? s.id === own.id : s.projectId === terminal.projectId && !s.worktree),
  );
}

/** The sessions its output may be quoted to: its own, else the ones of its project still open. */
export function sessionsNear(
  terminal: Pick<WorkTerminal, "projectId" | "sessionId">,
  sessions: readonly NearSession[],
): NearSession[] {
  const own = sessions.find((s) => s.id === terminal.sessionId);
  if (own) return [own];
  return sessions.filter((s) => s.projectId === terminal.projectId && s.status !== "archived");
}

/** Selected output as a message's code block, with a fence no line of it can close. */
export function quoteOutput(draft: string, selection: string): string {
  const text = selection.replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "");
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${draft ? `${draft.replace(/\s+$/, "")}\n\n` : ""}${fence}\n${text}\n${fence}\n`;
}
