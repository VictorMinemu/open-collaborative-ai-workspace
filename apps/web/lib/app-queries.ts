"use client";

import {
  type AppCard,
  AppCard as AppCardReply,
  AppChangedEvent,
  AppDetail,
  AppList,
  AppOpened,
  AppPeople,
  type AppServiceAllow,
  AppServiceViews,
  type AppShareInput,
  AppShares,
  type AppUnshare,
  AppVersions,
  connectLanguage,
  EphemeralTypes,
  topic,
} from "@ocw/contracts";
import type { TopicListener } from "@ocw/realtime-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { openAgentWithText } from "@/components/messaging/personal/follow-ups";
import { usePersonalAgents } from "./agent-queries";
import { api, isApiError } from "./api";
import { useMe } from "./queries";
import { useRealtime } from "./realtime";

/** Mini apps made by talking (ADR-0173). The API decides everything; `role` only chooses which actions to show. */
export const appKeys = {
  all: ["apps"] as const,
  list: (deleted = false) => ["apps", "list", deleted] as const,
  one: (id: string) => ["apps", id] as const,
  versions: (id: string) => ["apps", id, "versions"] as const,
  shares: (id: string) => ["apps", id, "shares"] as const,
  people: (id: string) => ["apps", id, "people"] as const,
  services: (id: string) => ["apps", id, "services"] as const,
};
export const appPath = (id: string) => `/mini-apps/${encodeURIComponent(id)}`;
const at = (id: string, rest = "") => `/api/v1/apps/${encodeURIComponent(id)}${rest}`;
const retry = (count: number, error: unknown) =>
  !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 2;

export function useApps({ deleted = false, enabled = true } = {}) {
  return useQuery({
    enabled,
    queryKey: appKeys.list(deleted),
    queryFn: ({ signal }) =>
      api.get(deleted ? "/api/v1/apps?deleted=true" : "/api/v1/apps", { signal, schema: AppList }),
    retry,
    refetchOnMount: "always",
  });
}

/** `useAppLive` says when it changed; asked again now and then for whoever missed it. */
export function useApp(id: string) {
  return useQuery({
    queryKey: appKeys.one(id),
    queryFn: ({ signal }) => api.get(at(id), { signal, schema: AppDetail }),
    retry,
    refetchOnMount: "always",
    refetchInterval: 60_000,
  });
}

export function useAppVersions(id: string, enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: appKeys.versions(id),
    queryFn: ({ signal }) => api.get(at(id, "/versions"), { signal, schema: AppVersions }),
    retry,
    refetchOnMount: "always",
  });
}

/** One opening: an address that works once, for two minutes. It is never cached. */
export const openApp = (id: string) => api.post(at(id, "/open"), { body: {}, schema: AppOpened });

export const reportAppProblem = (id: string, report: { versionId: string; message: string; line?: number }) =>
  api.post(at(id, "/problems"), { body: report }).catch(() => {});

function useChange<T, R>(run: (input: T) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: run, onSuccess: () => qc.invalidateQueries({ queryKey: appKeys.all }) });
}
export const useRenameApp = (id: string) =>
  useChange((body: Partial<Pick<AppCard, "name" | "icon" | "description">>) =>
    api.patch(at(id), { body, schema: AppCardReply }),
  );
export const useDeleteApp = () => useChange((id: string) => api.post(at(id, "/delete"), { body: {} }));
export const useUndeleteApp = () => useChange((id: string) => api.post(at(id, "/undelete"), { body: {} }));
export const useRestoreVersion = (id: string) =>
  useChange((versionId: string) => api.post(at(id, `/versions/${versionId}/restore`), { body: {} }));

export function useAppShares(id: string) {
  return useQuery({
    queryKey: appKeys.shares(id),
    queryFn: ({ signal }) => api.get(at(id, "/shares"), { signal, schema: AppShares }),
    retry,
    refetchOnMount: "always",
  });
}
export function useAppPeople(id: string, enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: appKeys.people(id),
    queryFn: ({ signal }) => api.get(at(id, "/people"), { signal, schema: AppPeople }),
    retry,
  });
}
export const useShareApp = (id: string) =>
  useChange((share: AppShareInput) =>
    api.post(at(id, "/shares"), { body: { shares: [share] }, schema: AppShares }),
  );
export const useUnshareApp = (id: string) =>
  useChange((from: AppUnshare) => api.post(at(id, "/shares/remove"), { body: from, schema: AppShares }));
/** The connected services of an app, with the accounts of whoever looks (ADR-0186). */
export function useAppServices(id: string) {
  return useQuery({
    queryKey: appKeys.services(id),
    queryFn: ({ signal }) => api.get(at(id, "/services"), { signal, schema: AppServiceViews }),
    retry,
    refetchOnMount: "always",
  });
}
export const useAllowService = (id: string) =>
  useChange(({ key, ...body }: AppServiceAllow & { key: string }) =>
    api.post(at(id, `/services/${encodeURIComponent(key)}/allow`), { body, schema: AppServiceViews }),
  );
export const useStopService = (id: string) =>
  useChange((key: string) =>
    api.post(at(id, `/services/${encodeURIComponent(key)}/stop`), { body: {}, schema: AppServiceViews }),
  );
export const useTransferApp = (id: string) =>
  useChange((userId: string) => api.post(at(id, "/transfer"), { body: { userId } }));

/**
 * Keeps an app and its rows as they are for everybody (ADR-0173). An event names collections, never what is in them;
 * the page asks again with the person's own rights. `null` listens only for apps that come and go.
 */
export function useAppLive(id: string | null, rowsChanged?: (collections: string[]) => void) {
  const qc = useQueryClient();
  const client = useRealtime();
  const viewer = useMe({ enabled: false }).data?.user.id ?? null;
  const rows = useRef(rowsChanged);
  rows.current = rowsChanged;
  useEffect(() => {
    if (!client || !viewer) return;
    const again = () => void qc.invalidateQueries({ queryKey: appKeys.all });
    const heard: TopicListener = (frame) => {
      if (frame.op !== "eph" || frame.type !== EphemeralTypes.appChanged) return;
      const event = AppChangedEvent.safeParse(frame.data).data;
      if (!event || (id && event.appId !== id)) return;
      if (event.app) again();
      if (event.collections.length) rows.current?.(event.collections);
    };
    // Also after a gap, when nobody knows what was missed.
    const onSubscribed = () => {
      again();
      rows.current?.(["*"]);
    };
    const stops = [client.subscribe(topic("user", viewer), heard)];
    if (id) stops.push(client.subscribe(topic("app", id), heard, { onSubscribed, onRevoked: again }));
    return () => {
      for (const stop of stops) stop();
    };
  }, [client, viewer, id, qc]);
}

const COPY = {
  en: {
    create: "Make me a mini app to ",
    ideas: {
      "Issue tracker":
        "Make me an issue tracker where my team writes bugs and ideas, with priority and status.",
      "Truck log":
        "Make me a mini app to keep track of our trucks: driver, kilometres, next service and incidents.",
      "Weekly budget":
        "Make me a mini app for our weekly budget: income, spending by category and what is left.",
      "Inspection form":
        "Make me an inspection form with a checklist, notes and the result, and a list of past ones.",
    } as Record<string, string>,
    change: (name: string) => `In my mini app “${name}”, `,
    fix: (name: string, problem: string) =>
      `My mini app “${name}” shows this problem, please fix it: ${problem}`,
  },
  es: {
    create: "Hazme una mini app para ",
    ideas: {
      "Issue tracker":
        "Hazme un issue tracker donde mi equipo apunte errores y mejoras, con prioridad y estado.",
      "Truck log":
        "Hazme una mini app para llevar los camiones: conductor, kilómetros, próxima revisión e incidencias.",
      "Weekly budget":
        "Hazme una mini app para el presupuesto semanal: ingresos, gastos por categoría y lo que queda.",
      "Inspection form":
        "Hazme un formulario de inspección con lista de puntos, notas y resultado, y la lista de las anteriores.",
    } as Record<string, string>,
    change: (name: string) => `En mi mini app «${name}», `,
    fix: (name: string, problem: string) => `Mi mini app «${name}» da este problema, arréglalo: ${problem}`,
  },
};

/** Opens the person's agent with the start of a request in its box. Nothing is sent for them. */
export function useAskAgent() {
  const router = useRouter();
  const agents = usePersonalAgents();
  const viewer = useMe({ enabled: false }).data?.user.id ?? null;
  const agent = agents.data?.bots.find((b) => b.status === "ready") ?? agents.data?.bots[0];
  const copy = COPY[connectLanguage(typeof navigator === "undefined" ? null : navigator.language)];
  const ask = (text: string) => {
    if (!agent) return router.push("/agent");
    openAgentWithText({ agent, viewer, text, push: (href) => router.push(href) });
  };
  return {
    agentName: agent?.name ?? null,
    pending: agents.isPending,
    create: () => ask(copy.create),
    idea: (label: string) => ask(copy.ideas[label] ?? copy.create),
    change: (name: string) => ask(copy.change(name)),
    fix: (name: string, problem: string) => ask(copy.fix(name, problem)),
  };
}
