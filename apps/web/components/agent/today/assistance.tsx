"use client";
import {
  type CoordinationCase,
  EventTypes,
  PreparationStatus,
  SearchOverview,
  topic as stream,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useTopic } from "@/lib/realtime";
import { format, type Say } from "./language";
import { type Assistance, briefSuggestion, findSignals } from "./signals";

export function useAssistance(
  scope: string,
  viewer: string,
  agent: string | undefined,
  inboxAvailable: boolean,
  canPost: boolean,
  items: CoordinationCase[],
  say: Say,
) {
  const [topic, setTopic] = useState<string | null>(null);
  const qc = useQueryClient();
  const enabled = inboxAvailable && !!agent && canPost;
  const key = ["coordination", scope, "preparation", viewer, agent] as const;
  const preparation = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.get("/api/v1/preparation", { schema: PreparationStatus, signal }),
    enabled,
    refetchInterval: 60000,
    retry: false,
    gcTime: 0,
  });
  useTopic(stream("user", viewer), (frame) => {
    if (enabled && frame.op === "ev" && frame.type === EventTypes.coordinationChanged)
      void preparation.refetch();
  });
  const grant = enabled && !preparation.isError ? preparation.data : undefined;
  const search = useQuery({
    queryKey: ["private-evidence", scope, topic],
    queryFn: ({ signal }) =>
      api.get(`/api/v1/search?q=${encodeURIComponent(topic ?? "")}`, { schema: SearchOverview, signal }),
    enabled: inboxAvailable && !!topic,
    refetchInterval: 60000,
    retry: false,
    gcTime: 0,
  });
  useEffect(() => {
    if (!inboxAvailable) setTopic(null);
  }, [inboxAvailable]);
  const assistance: Assistance = {
    watch: setTopic,
    prepare: async (on) => {
      const status = await api.post("/api/v1/preparation", {
        body: on ? { enabled: true, agentId: agent, requestId: crypto.randomUUID() } : { enabled: false },
        schema: PreparationStatus,
      });
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData(key, status);
    },
  };
  const signals =
    search.data && inboxAvailable && topic && !search.isError
      ? findSignals(search.data, search.dataUpdatedAt)
      : [];
  const panel = (
    <>
      {grant?.active && grant.expiresAt && (
        <p className="text-sm text-muted-foreground">
          {say(
            `Preparación privada hasta ${format(grant.expiresAt, say)} · Quedan ${grant.remaining} de 3.`,
            `Private preparation until ${format(grant.expiresAt, say)} · ${grant.remaining} of 3 left.`,
          )}
        </p>
      )}
      {grant?.briefs.map((brief) => {
        const item = items.find((c) => c.id === brief.caseId);
        if (!item) return null;
        const suggestion = briefSuggestion(item, brief, viewer, say);
        if (!suggestion) return null;
        return (
          <section
            key={item.id}
            className="space-y-1 border-l-2 border-primary/30 pl-3 text-sm wrap-anywhere"
          >
            <p className="text-xs text-muted-foreground">
              {say("Solo para ti", "Only you")} · {format(brief.preparedAt, say)}
            </p>
            <Link href={`/agent?request=${item.id}`} className="font-medium hover:underline">
              {item.subject}
            </Link>
            <p>{suggestion.reason}</p>
            <p className="text-muted-foreground">
              {say("Borrador sin enviar", "Unsent draft")} · “{suggestion.draft}”
            </p>
          </section>
        );
      })}
      {inboxAvailable && topic && (
        <div className="space-y-2 text-sm" aria-live="polite">
          <p className="font-medium">
            {say("Seguimiento privado", "Private watch")} · {topic}
          </p>
          {search.isError ? (
            <p>
              {say(
                "No he podido comprobar las fuentes. Volveré a intentarlo.",
                "Sources unavailable. I’ll check again.",
              )}
            </p>
          ) : search.isPending ? (
            <p>{say("Buscando…", "Searching…")}</p>
          ) : !signals.length ? (
            <p>
              {say(
                "No veo coincidencias recientes en las fuentes consultadas.",
                "No recent matches in the sources checked.",
              )}
            </p>
          ) : (
            signals.map((s) => (
              <Link key={s.href} href={s.href} className="block rounded-lg border p-3 hover:bg-muted/60">
                <span className="text-muted-foreground">
                  {s.label} · {format(new Date(s.at).toISOString(), say)}
                </span>
                {s.risk && (
                  <strong className="block text-amber-700 dark:text-amber-400">
                    {say("Posible incidencia. Comprueba la fuente.", "Potential issue. Check the source.")}
                  </strong>
                )}
                <span className="block">{s.excerpt}</span>
              </Link>
            ))
          )}
        </div>
      )}
    </>
  );
  return { assistance, panel };
}
