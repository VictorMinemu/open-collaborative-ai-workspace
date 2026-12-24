"use client";
import {
  BRIEF_REQUEST,
  type CoordinationCase,
  CreateAgentChatResponse,
  SearchOverview,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { agentKeys } from "@/lib/agent-queries";
import { api } from "@/lib/api";
import { agentChatPath } from "../model";
import { format, type Say } from "./language";
import { type Assistance, findSignals, nextBrief, type PreparationWindow } from "./signals";

type Draft = { id: string; version: number; chatId: string | null };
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
  const [grant, setGrant] = useState<PreparationWindow | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const processing = useRef(false);
  const qc = useQueryClient();
  const [running, setRunning] = useState(false);
  const enabled = inboxAvailable && !!agent && canPost;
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
    if (!inboxAvailable) {
      setTopic(null);
      setDrafts([]);
    }
    if (!enabled) setGrant(null);
  }, [inboxAvailable, enabled]);
  useEffect(() => {
    if (!grant) return;
    const t = setTimeout(() => setGrant(null), Math.max(0, grant.until - Date.now()));
    return () => clearTimeout(t);
  }, [grant]);
  useEffect(() => {
    if (
      !enabled ||
      !grant ||
      !agent ||
      running ||
      processing.current ||
      document.visibilityState !== "visible"
    )
      return;
    const c = nextBrief(items, viewer, grant, Date.now());
    if (!c) return;
    processing.current = true;
    setRunning(true);
    setGrant(
      grant.left <= 1 ? null : { ...grant, left: grant.left - 1, seen: new Set([...grant.seen, c.id]) },
    );
    const saved = (chatId: string | null) =>
      setDrafts((old) => [...old.slice(-2), { id: c.id, version: c.version, chatId }]);
    void api
      .post(`/api/v1/agents/${agent}/chats`, {
        body: {
          body: BRIEF_REQUEST,
          caseRef: { id: c.id, version: c.version },
          mentions: [],
          clientMessageId: crypto.randomUUID(),
        },
        schema: CreateAgentChatResponse,
      })
      .then(
        ({ chat }) => {
          saved(chat.id);
          void qc.invalidateQueries({ queryKey: agentKeys.chats(agent) });
          void qc.invalidateQueries({ queryKey: agentKeys.personal });
        },
        () => saved(null),
      )
      .finally(() => {
        processing.current = false;
        setRunning(false);
      });
  }, [enabled, grant, agent, items, viewer, running, qc]);
  const assistance: Assistance = {
    watch: setTopic,
    prepare: (on) => {
      const since = Date.now();
      setGrant(
        on && enabled
          ? { since, until: since + 1800000, left: 3, seen: new Set(items.map((i) => i.id)) }
          : null,
      );
    },
  };
  const signals =
    search.data && inboxAvailable && topic && !search.isError
      ? findSignals(search.data, search.dataUpdatedAt)
      : [];
  const panel = (
    <>
      {enabled && grant && (
        <p className="text-sm text-muted-foreground">
          {say(
            "Preparación privada activa. Peticiones restantes, ",
            "Private preparation enabled. Remaining requests, ",
          )}
          {grant.left}
        </p>
      )}
      {agent &&
        inboxAvailable &&
        drafts.map((d) => {
          const item = items.find((c) => c.id === d.id && c.version === d.version);
          if (!item) return null;
          return d.chatId ? (
            <Link
              key={d.id}
              className="block text-sm font-medium text-primary hover:underline"
              href={`${agentChatPath(agent, d.chatId)}?request=${d.id}`}
            >
              {say("He abierto una revisión privada de ", "I’ve opened a private review of ")}“{item.subject}”
            </Link>
          ) : (
            <p key={d.id}>
              {say(
                "No pude preparar la petición. Sigue pendiente.",
                "I couldn’t prepare this request. It remains open.",
              )}
            </p>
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
