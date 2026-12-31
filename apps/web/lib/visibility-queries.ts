"use client";

import {
  AudiencePeople,
  AudiencePreview,
  type SessionAudienceInput,
  type UpdateWorkSessionVisibilityRequest,
  UpdateWorkSessionVisibilityResult,
  WorkProjectDetail,
  WorkSessionVisibilityView,
} from "@ocw/contracts";
import { keepPreviousData, type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { api } from "./api";
import type { TranscriptRead } from "./live-answers";
import { viewInput } from "./session-visibility";
import { useWorkSessionScope, type WorkSessionScope, workSessionScope, wzKeys } from "./workzone-queries";

/**
 * Who can see a Work Zone session (Phase 07.9, UI-SPEC Surface 1): the panel's data and its one write. Everything
 * here is the API's answer; the browser never filters people, counts viewers or decides who may change it.
 */

export const visKeys = {
  view: (sessionId: string) => ["wz", "visibility", sessionId] as const,
  people: (sessionId: string, q: string) => ["wz", "visibility", sessionId, "people", q] as const,
  audience: (projectId: string) => ["wz", "audience", projectId] as const,
  audiencePeople: (projectId: string, q: string) => ["wz", "audience", projectId, "people", q] as const,
  preview: (projectId: string, key: string) => ["wz", "audience", projectId, "preview", key] as const,
  projectTeams: (unitId: string) => ["wz", "audience", "teams", unitId] as const,
};

/**
 * Opening the editor requires a fresh audience. The header label comes from the session detail.
 */
export function useSessionVisibility(sessionId: string, opts: { enabled?: boolean } = {}) {
  return useQuery({
    enabled: opts.enabled ?? true,
    queryKey: visKeys.view(sessionId),
    queryFn: ({ signal }) => readVisibility(sessionId, signal),
    staleTime: 0,
    retry: 1,
  });
}

function readVisibility(id: string, signal: AbortSignal) {
  return api.get(`/api/v1/work-sessions/${id}/visibility`, { schema: WorkSessionVisibilityView, signal });
}

export function visibilityEditable(view: WorkSessionVisibilityView) {
  return view.viewerCan.change && view.viewerState !== "left_project" && view.project.kind !== "hidden";
}

/** A reader can inspect the permitted audience. A write also needs this login's
 * current detail and the visibility endpoint's independent decision. */
function currentEditor(qc: QueryClient, scope: WorkSessionScope) {
  if (!scope.viewer || !scope.current()) return;
  const detail = qc.getQueryData<TranscriptRead>(wzKeys.session(scope.id));
  const visibility = qc.getQueryState<WorkSessionVisibilityView>(visKeys.view(scope.id));
  const view = visibility?.status === "success" ? visibility.data : undefined;
  if (
    !view ||
    !visibilityEditable(view) ||
    !detail ||
    detail.rightsPending ||
    detail.viewerState === "left_project" ||
    !detail.viewerCan?.includes("work_session.visibility") ||
    detail.session.id !== scope.id ||
    detail.session.createdBy !== view.owner.userId ||
    detail.session.teamProjectHidden ||
    detail.session.scratch ||
    detail.session.folderStatus ||
    detail.session.projectId === scope.id
  )
    return;
  return view;
}

function sameAudience(a: WorkSessionVisibilityView, b: WorkSessionVisibilityView) {
  return a.owner.userId === b.owner.userId && JSON.stringify(viewInput(a)) === JSON.stringify(viewInput(b));
}

/** A successful narrowing also invalidates the sender's own session detail.
 * Hide private names while checking. Only the same editor and audience can
 * resume the original eight-second offer, never a later login or decision. */
export function createAudienceUndo(qc: QueryClient, scope: WorkSessionScope) {
  type State = "checking" | "allowed" | "denied";
  type Offer = {
    from: WorkSessionVisibilityView;
    show: (duration: number, close: () => void) => void;
    hide: () => void;
    suspend?: (() => void) | undefined;
    expires: number;
  };
  type Write = ReturnType<typeof useUpdateSessionVisibility>["update"];
  let writer: Write | undefined;
  let state: State = "checking";
  let offer: Offer | null = null;
  let visible: (() => void) | null = null;

  function hide() {
    if (!visible) return;
    visible = null;
    if (offer?.suspend) offer.suspend();
    else offer?.hide();
  }
  function clear() {
    const current = offer;
    const dismiss = visible || current?.suspend;
    visible = null;
    offer = null;
    if (dismiss) current?.hide();
  }
  function sync(next: State, now = Date.now(), update?: Write) {
    const fresh = workSessionScope(qc, scope.id);
    if (fresh !== scope) {
      if (scope.signal.reason === "refresh" && scope.login === fresh.login && scope.viewer === fresh.viewer)
        hide();
      else clear();
      scope = fresh;
      writer = undefined;
    }
    if (update) writer = update;
    state = next;
    if (!offer) return;
    if (!scope.current() || next === "denied" || offer.expires <= now) return clear();
    if (next === "checking") return hide();
    // The detail and audience are separate reads. If the detail arrives
    // first, keep the original deadline and hide names and actions.
    const audience = qc.getQueryState(visKeys.view(scope.id));
    if (!audience || audience.status === "pending") return hide();
    const current = currentEditor(qc, scope);
    if (!current || !sameAudience(current, offer.from)) return clear();
    if (visible) return;
    const close = () => {
      if (visible !== close) return;
      visible = null;
      offer = null;
    };
    visible = close;
    offer.show(offer.expires - now, close);
  }
  return {
    active: () => offer !== null,
    take(close: () => void, now = Date.now()) {
      if (!writer || visible !== close || !offer || now >= offer.expires || !scope.current()) return null;
      clear();
      return { scope, update: writer };
    },
    sync,
    clear,
    offer(
      from: Offer["from"],
      show: Offer["show"],
      dismiss: Offer["hide"],
      now = Date.now(),
      suspend?: () => void,
    ) {
      clear();
      offer = { from, show, hide: dismiss, suspend, expires: now + 8_000 };
      sync(state, now);
    },
  };
}

/** Serialize choices within a single decision. A new scope gets its own chain.
 * A superseded choice or a late response must never restore a withdrawn editor. */
export function createVisibilityWriter(qc: QueryClient, scope: WorkSessionScope) {
  let chain: Promise<unknown> = Promise.resolve();
  let latest = 0;
  return (input: UpdateWorkSessionVisibilityRequest, undoFrom?: WorkSessionVisibilityView) => {
    const ticket = ++latest;
    const run = chain
      .catch(() => undefined)
      .then(async () => {
        const before = currentEditor(qc, scope);
        if (!before || ticket !== latest) return null;
        try {
          if (undoFrom) {
            // The dialog may have closed since the toast appeared. Never undo another editor's choice.
            const live = await readVisibility(scope.id, scope.signal);
            const current = currentEditor(qc, scope);
            if (!current || ticket !== latest || !sameAudience(current, undoFrom)) return null;
            if (!visibilityEditable(live) || !sameAudience(live, undoFrom)) {
              qc.setQueryData(visKeys.view(scope.id), live);
              return null;
            }
          }
          const result = await api.put(`/api/v1/work-sessions/${scope.id}/visibility`, {
            body: input,
            schema: UpdateWorkSessionVisibilityResult,
            signal: scope.signal,
          });
          const current = currentEditor(qc, scope);
          if (
            !current ||
            ticket !== latest ||
            before.owner.userId !== current.owner.userId ||
            result.visibility.owner.userId !== current.owner.userId ||
            (!sameAudience(current, before) && !sameAudience(current, result.visibility))
          )
            return null;
          qc.setQueryData(visKeys.view(scope.id), result.visibility);
          return result;
        } catch (error) {
          if (!currentEditor(qc, scope) || ticket !== latest) return null;
          throw error;
        }
      });
    chain = run;
    return run;
  };
}

export function useUpdateSessionVisibility(sessionId: string) {
  const qc = useQueryClient();
  const scope = useWorkSessionScope(sessionId);
  const write = useMemo(() => createVisibilityWriter(qc, scope), [qc, scope]);
  const [pending, setPending] = useState(0);
  const update = useCallback(
    (input: UpdateWorkSessionVisibilityRequest, undoFrom?: WorkSessionVisibilityView) => {
      setPending((n) => n + 1);
      return write(input, undoFrom).finally(() => setPending((n) => n - 1));
    },
    [write],
  );
  return { update, pending: pending > 0, scope };
}

/** People an editor may add to an existing session (`GET /work-sessions/:id/visibility/people?q=`, project access). */
export function useVisibilityPeople(sessionId: string, q: string, enabled: boolean) {
  const needle = q.trim();
  return useQuery({
    enabled,
    queryKey: visKeys.people(sessionId, needle),
    queryFn: ({ signal }) =>
      api.get(
        `/api/v1/work-sessions/${sessionId}/visibility/people${needle ? `?q=${encodeURIComponent(needle)}` : ""}`,
        { schema: AudiencePeople, signal },
      ),
    gcTime: 0,
    staleTime: 0,
  });
}

/** People who may see a session not started yet on repository `projectId` (draft mode, the new-session dialog). */
export function useAudiencePeople(projectId: string, q: string, enabled: boolean) {
  const needle = q.trim();
  return useQuery({
    enabled,
    queryKey: visKeys.audiencePeople(projectId, needle),
    queryFn: ({ signal }) =>
      api.get(
        `/api/v1/projects/${projectId}/audience/people${needle ? `?q=${encodeURIComponent(needle)}` : ""}`,
        { schema: AudiencePeople, signal },
      ),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
}

/** The query string of a draft audience for the preview (`kind`, comma lists of ids). */
export function previewQuery(input: SessionAudienceInput): string {
  const p = new URLSearchParams({ kind: input.kind });
  if (input.kind === "teams") p.set("teamIds", input.teamIds.join(","));
  if (input.kind === "people") p.set("userIds", input.userIds.join(","));
  return p.toString();
}

/** Who a draft audience would show the new session to (`GET /projects/:projectId/audience/preview`). */
export function useAudiencePreview(projectId: string, input: SessionAudienceInput) {
  const qs = previewQuery(input);
  return useQuery({
    queryKey: visKeys.preview(projectId, qs),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/projects/${projectId}/audience/preview?${qs}`, { schema: AudiencePreview, signal }),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    retry: false,
  });
}

/** A team project's assigned teams for the draft Team picker (`GET /work-projects/:unitId`, project access). */
export function useProjectTeams(unitId: string | null) {
  return useQuery({
    enabled: unitId !== null,
    queryKey: visKeys.projectTeams(unitId ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/work-projects/${unitId}`, { schema: WorkProjectDetail, signal }),
    select: (d) => d.teams,
    staleTime: 30_000,
  });
}
