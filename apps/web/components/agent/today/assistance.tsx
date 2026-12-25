"use client";
import {
  type CoordinationCase,
  EventTypes,
  PreparationStatus,
  SearchOverview,
  topic as stream,
} from "@ocw/contracts";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useCreateAgentChat } from "@/lib/agent-queries";
import { api } from "@/lib/api";
import { useTopic } from "@/lib/realtime";
import { agentChatPath } from "../model";
import { format, type Say } from "./language";
import {
  activateBriefs,
  type BriefSession,
  briefKey,
  dispatchBriefs,
  pendingBrief,
} from "./proactive-briefs";
import { type Assistance, findSignals } from "./signals";

export function useAssistance(
  scope: string,
  viewer: string,
  agent: string | undefined,
  inboxAvailable: boolean,
  canPost: boolean,
  items: CoordinationCase[],
  say: Say,
  embedded = false,
) {
  const [topic, setTopic] = useState<string | null>(null);
  const qc = useQueryClient();
  const enabled = inboxAvailable && !!agent && canPost;
  const key = ["coordination", scope, "preparation", viewer, agent] as const;
  const preparation = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      api.get("/api/v1/preparation?window=true", { schema: PreparationStatus, signal }),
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
  const consentKey = useMemo(() => briefKey(scope, viewer, agent ?? ""), [scope, viewer, agent]);
  const { data: session } = useQuery<BriefSession | null>({
    queryKey: consentKey,
    queryFn: skipToken,
    gcTime: 30 * 60 * 1000,
  });
  const generation = useRef(0);
  const { mutateAsync: create } = useCreateAgentChat(agent ?? "");
  const disableAgentBriefs = () => {
    generation.current++;
    qc.setQueryData(consentKey, null);
  };
  // Desk remounts on account, organization or agent change. Invalidate any pending opt-in.
  useEffect(() => {
    if (!enabled) return;
    return () => {
      generation.current++;
    };
  }, [enabled]);
  useEffect(() => {
    if (!session) return;
    if ((grant && grant.window?.id !== session.windowId) || !enabled || preparation.isError) {
      qc.setQueryData(consentKey, null);
      return;
    }
    const timer = setTimeout(
      () => qc.setQueryData(consentKey, null),
      Math.max(0, session.until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [qc, consentKey, session, grant, enabled, preparation.isError]);
  const agentBriefsActive = !!(
    session &&
    grant?.window?.id === session.windowId &&
    grant.window.agentId === agent &&
    session.until > Date.now()
  );
  useEffect(() => {
    if (agentBriefsActive && grant) void dispatchBriefs(qc, consentKey, grant, items, create);
  }, [agentBriefsActive, grant, items, create, qc, consentKey]);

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
  async function setPreparation(on: boolean) {
    const status = await api.post("/api/v1/preparation?window=true", {
      body: on ? { enabled: true, agentId: agent, requestId: crypto.randomUUID() } : { enabled: false },
      schema: PreparationStatus,
    });
    await qc.cancelQueries({ queryKey: key });
    qc.setQueryData(key, status);
    return status;
  }
  // Called only after the member confirms the private model use separately.
  async function enableAgentBriefs() {
    if (!enabled) return false;
    const token = ++generation.current;
    let status = (await preparation.refetch({ throwOnError: true })).data;
    if (!status || generation.current !== token) return false;
    if (
      !status.expiresAt ||
      Date.parse(status.expiresAt) <= Date.now() ||
      (!status.active && !status.briefs.length)
    )
      status = await setPreparation(true);
    return generation.current === token && activateBriefs(qc, consentKey, status);
  }
  const assistance: Assistance = {
    watch: setTopic,
    prepare: async (on) => {
      if (!on) disableAgentBriefs();
      await setPreparation(on);
    },
  };
  const signals =
    search.data && inboxAvailable && topic && !search.isError
      ? findSignals(search.data, search.dataUpdatedAt)
      : [];
  const entries =
    agent && grant?.window?.agentId === agent
      ? grant.briefs.flatMap((brief) => {
          const item = pendingBrief(items, viewer, brief);
          if (!item) return [];
          const turn = agentBriefsActive ? session?.turns[item.id] : undefined;
          const requestHref = `/agent?request=${item.id}`;
          const href =
            typeof turn === "object"
              ? `${agentChatPath(agent, turn.chatId)}?request=${item.id}`
              : requestHref;
          const label =
            typeof turn === "object"
              ? say("Abrir el chat privado del encargo", "Open private request chat")
              : turn === "failed"
                ? say(
                    "No se pudo iniciar el chat. Revisar encargo",
                    "Couldn’t start the chat. Review request",
                  )
                : agentBriefsActive
                  ? say("Abriendo el chat privado…", "Opening private chat…")
                  : null;
          return [{ brief, item, href, label, requestHref }];
        })
      : [];
  const latest = entries.at(-1);
  const panel = embedded ? (
    agentBriefsActive &&
    latest && (
      <Link className="block text-sm font-medium hover:underline" href={latest.href}>
        {latest.label}
      </Link>
    )
  ) : (
    <>
      {grant?.window?.agentId === agent && grant?.expiresAt && (grant.active || agentBriefsActive) && (
        <p className="text-sm text-muted-foreground">
          {agentBriefsActive
            ? say("Preparación con IA", "AI preparation")
            : say("Preparación privada", "Private preparation")}
          {" · "}
          {say(
            `Hasta ${format(grant.expiresAt, say)} · Quedan ${grant.remaining} de 3.`,
            `Until ${format(grant.expiresAt, say)} · ${grant.remaining} of 3 left.`,
          )}
        </p>
      )}
      {entries.map(({ brief, item, href, label, requestHref }) => (
        <section key={item.id} className="space-y-1 border-l-2 border-primary/30 pl-3 text-sm wrap-anywhere">
          <p className="text-xs text-muted-foreground">
            {say("Solo para ti", "Only you")} · {format(brief.preparedAt, say)}
          </p>
          <Link href={requestHref} className="font-medium hover:underline">
            {item.subject}
          </Link>
          {brief.deadline === "overlap" && (
            <p>
              {say(
                "Otro compromiso vence a menos de una hora de este plazo.",
                "Another deadline falls within an hour of this one.",
              )}
            </p>
          )}
          {brief.deadline === "overdue" && (
            <p>{say("El plazo ya había vencido.", "The deadline had already passed.")}</p>
          )}
          {brief.deadline === "missing" && <p>{say("Sin plazo propuesto.", "No proposed deadline.")}</p>}
          {label && (
            <Link href={href} className="block text-primary hover:underline">
              {label}
            </Link>
          )}
        </section>
      ))}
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
  return { assistance, panel, enableAgentBriefs, disableAgentBriefs, agentBriefsActive };
}
