"use client";

import {
  CARD_ROOTS,
  CardFile,
  CardFileRef,
  CardListAnswer,
  CardRoot,
  CardTextAnswer,
  EventTypes,
  SkillPath,
  topic,
} from "@ocw/contracts";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { scheduledPath } from "@/components/agent/model";
import { api } from "./api";
import { filesPath } from "./file-refs";
import type { FilesTreeInput } from "./files-tree";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

export function isCardRoot(root: string | null): root is CardRoot {
  return CardRoot.safeParse(root).success;
}
export function cardHref(ref: CardFileRef, text = false, path?: string) {
  const search = new URLSearchParams({ root: ref.root, ref: ref.id });
  if (text) search.set("mode", "text");
  if (path) search.set("file", path);
  return filesPath(ref.agentId) + "?" + search.toString();
}
export function cardTarget(ref: CardFileRef) {
  switch (ref.root) {
    case "automation":
      return scheduledPath(ref.agentId) + "?task=" + encodeURIComponent(ref.id);
    case "connector":
      return "/connectors/" + encodeURIComponent(ref.id);
    case "skill-card":
      return "/skills/" + encodeURIComponent(ref.id);
  }
}
export function cardFromQuery(agentId: string, query: Pick<URLSearchParams, "get">): CardFileRef | null {
  const root = query.get("root");
  const file = query.get("file");
  if (file !== null && (root !== "skill-card" || !SkillPath.safeParse(file).success)) return null;
  const parsed = CardFileRef.safeParse({ root, id: query.get("ref"), agentId });
  return parsed.success ? parsed.data : null;
}
const base = (agentId: string, root: CardRoot) => ["files", "cards", agentId, root] as const;
const refQuery = (ref: CardFileRef) => "?ref=" + encodeURIComponent(JSON.stringify(ref));
const detail = (ref: CardFileRef) => ({
  queryKey: [...base(ref.agentId, ref.root), "card", ref.id],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get("/api/v1/files/card" + refQuery(ref), { schema: CardFile, signal }),
  retry: false,
  staleTime: 15000,
  gcTime: 0,
});
export function useFileCard(ref: CardFileRef) {
  return useQuery(detail(ref));
}
export function fetchCardText(ref: CardFileRef, signal?: AbortSignal) {
  return api.get("/api/v1/files/card/text" + refQuery(ref), { schema: CardTextAnswer, signal });
}
export function useCardText(ref: CardFileRef, enabled: boolean) {
  return useQuery({
    queryKey: [...base(ref.agentId, ref.root), "text", ref.id],
    queryFn: ({ signal }) => fetchCardText(ref, signal),
    enabled,
    retry: false,
    gcTime: 0,
  });
}
export function useCardRoots(agentId: string, expanded: readonly string[], folder?: string | null) {
  const me = useMe({ enabled: false }).data?.user.id;
  const qc = useQueryClient();
  useTopic(
    me ? topic("user", me) : null,
    (frame) => {
      if (frame.op !== "ev" && frame.op !== "eph") return;
      const root =
        frame.type === EventTypes.skillUpdated
          ? "skill-card"
          : frame.type === EventTypes.automationUpdated || frame.type === EventTypes.automationRunUpdated
            ? "automation"
            : frame.type === EventTypes.connectorProposalUpdated
              ? "connector"
              : null;
      if (root) void qc.invalidateQueries({ queryKey: base(agentId, root) });
    },
    undefined,
    () => void qc.invalidateQueries({ queryKey: ["files", "cards", agentId] }),
  );
  const queries = useQueries({
    queries: CARD_ROOTS.map((root) => ({
      queryKey: [...base(agentId, root), "list"],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get("/api/v1/agents/" + encodeURIComponent(agentId) + "/files/cards?root=" + root, {
          schema: CardListAnswer,
          signal,
        }),
      retry: false,
      gcTime: 0,
      refetchInterval: root === "connector" ? 30000 : (false as const),
    })),
  });
  const cards: NonNullable<FilesTreeInput["cards"]> = {};
  CARD_ROOTS.forEach((root, i) => {
    const q = queries[i];
    if (q?.data && !q.isError) cards[root] = q.data.entries;
  });
  const skills =
    cards["skill-card"]?.filter((s) => expanded.includes("skill-folder:" + s.id) || s.id === folder) ?? [];
  const files = useQueries({ queries: skills.map((s) => detail(s.ref)) });
  const skillFiles: Record<string, string[]> = {};
  skills.forEach((skill, i) => {
    const q = files[i];
    if (q?.isError) skillFiles[skill.id] = [];
    else if (q?.data?.kind === "skill") skillFiles[skill.id] = q.data.files;
  });
  return { cards, skillFiles, loading: queries.some((q) => q.isPending) };
}
