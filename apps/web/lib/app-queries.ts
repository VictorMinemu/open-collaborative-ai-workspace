"use client";

import {
  type AppCard,
  AppCard as AppCardReply,
  AppDetail,
  AppList,
  AppOpened,
  AppVersions,
  connectLanguage,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { openAgentWithText } from "@/components/messaging/personal/follow-ups";
import { usePersonalAgents } from "./agent-queries";
import { api, isApiError } from "./api";
import { useMe } from "./queries";

/** Mini apps made by talking (ADR-0173). The API decides everything; `role` only chooses which actions to show. */
export const appKeys = {
  all: ["apps"] as const,
  list: (deleted = false) => ["apps", "list", deleted] as const,
  one: (id: string) => ["apps", id] as const,
  versions: (id: string) => ["apps", id, "versions"] as const,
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

/** Asked again now and then, so an open app learns that somebody changed it. */
export function useApp(id: string) {
  return useQuery({
    queryKey: appKeys.one(id),
    queryFn: ({ signal }) => api.get(at(id), { signal, schema: AppDetail }),
    retry,
    refetchOnMount: "always",
    refetchInterval: 20_000,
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
