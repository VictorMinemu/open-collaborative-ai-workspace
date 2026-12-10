"use client";

import {
  EventTypes,
  type MemberDetailList,
  MemberList,
  type OrgUnit,
  OrgUnitList,
  topic,
  WorkProjectCreatedEvent,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useRef } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { memberKeys } from "@/lib/member-queries";
import { orgKeys } from "@/lib/org-queries";
import { queryKeys, useMe } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";

/**
 * The lead notice (07.22 D-01, WZE-04): when someone creates a project in a unit the viewer leads (or the nearest
 * ancestor with leads, 07.22-12), the API appends `work_project.created` to the viewer's `user:` stream. It is durable,
 * so a lead who reconnects within the stream's retention gets it replayed. Each event shows one toast, by name, with
 * Open to the project page, where Archive lives.
 *
 * The payload carries ids only and is untrusted (T-07.22-23-01): it is parsed with `WorkProjectCreatedEvent`, and every
 * name comes from the viewer's own readable queries (`GET /units`, `GET /members`, which the API filters). A name the
 * viewer cannot read falls back to a word, never an id (T-07.22-23-02).
 */

export const NOTICE_FALLBACK = { creator: "Someone", project: "a project", team: "your team" } as const;

type Names = {
  creator?: string | null | undefined;
  project?: string | null | undefined;
  team?: string | null | undefined;
};

const named = (value: string | null | undefined, fallback: string) => {
  const v = value?.trim();
  return v ? v : fallback;
};

/** "Ana Ruiz created Spring campaign in Marketing"; unknown names read "Someone" / "a project" / "your team". */
export function noticeText({ creator, project, team }: Names): string {
  return `${named(creator, NOTICE_FALLBACK.creator)} created ${named(project, NOTICE_FALLBACK.project)} in ${named(team, NOTICE_FALLBACK.team)}`;
}

/** The project page (Archive lives there, 07.22-14). */
export const workProjectHref = (unitId: string) => `/work-zone/projects/${unitId}`;

function cachedUnits(qc: QueryClient) {
  return qc.getQueryData<OrgUnitList>(orgKeys.units)?.units;
}

/** The units the viewer can read; refetched once when the new project is not in the cached list yet. */
async function readableUnits(qc: QueryClient, unitId: string) {
  const cached = cachedUnits(qc);
  if (cached?.some((u) => u.id === unitId)) return cached;
  try {
    const fresh = await qc.fetchQuery({
      queryKey: orgKeys.units,
      queryFn: ({ signal }) => api.get("/api/v1/units", { schema: OrgUnitList, signal }),
      staleTime: 0,
    });
    return fresh.units;
  } catch {
    return cached ?? [];
  }
}

/** The creator's name from the unit previews, then the cached member lists, then `GET /members` (the API decides). */
async function creatorName(
  qc: QueryClient,
  units: readonly Pick<OrgUnit, "leadPreview" | "memberPreview">[],
  userId: string,
): Promise<string | null> {
  for (const u of units) {
    const p = [...(u.leadPreview ?? []), ...(u.memberPreview ?? [])].find((m) => m.userId === userId);
    if (p) return p.displayName;
  }
  const lists = [
    qc.getQueryData<MemberList>(queryKeys.members),
    qc.getQueryData<MemberDetailList>(memberKeys.details),
  ];
  for (const list of lists) {
    const m = list?.members.find((x) => x.userId === userId);
    if (m) return m.displayName;
  }
  try {
    const list = await qc.ensureQueryData({
      queryKey: queryKeys.members,
      queryFn: ({ signal }) => api.get("/api/v1/members", { schema: MemberList, signal }),
    });
    return list.members.find((x) => x.userId === userId)?.displayName ?? null;
  } catch {
    return null;
  }
}

/**
 * One `user:` frame. Shows the toast for a valid `work_project.created`, once per event (`topic:seq`, the durable
 * event's identity, so a replay after reconnecting never repeats it). A refused payload is not remembered.
 */
export async function onWorkProjectFrame(
  qc: QueryClient,
  frame: TopicFrame,
  seen: Set<string>,
  open: (href: string) => void,
): Promise<void> {
  if (frame.op !== "ev" || frame.type !== EventTypes.workProjectCreated) return;
  const parsed = WorkProjectCreatedEvent.safeParse(frame.data);
  if (!parsed.success) return;
  const key = `${frame.topic}:${frame.seq}`;
  if (seen.has(key)) return;
  seen.add(key);

  const { unitId, parentId, actorId } = parsed.data;
  const units = await readableUnits(qc, unitId);
  const project = units.find((u) => u.id === unitId)?.name;
  const team = units.find((u) => u.id === parentId)?.name;
  const creator = await creatorName(qc, units, actorId);
  const href = workProjectHref(unitId);
  toast(noticeText({ creator, project, team }), {
    id: `work-project-created-${unitId}`,
    action: { label: "Open", onClick: () => open(href) },
  });
}

/** Mounted once by the app shell, on every page; renders nothing (the toast is the UI). */
export function WorkProjectNotices() {
  const qc = useQueryClient();
  const router = useRouter();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  const seen = useRef(new Set<string>());
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    void onWorkProjectFrame(qc, frame, seen.current, (href) => router.push(href));
  });
  return null;
}
