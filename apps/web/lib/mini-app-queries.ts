"use client";
import {
  Id,
  MiniAppDetails,
  MiniAppDone,
  MiniAppDraft,
  MiniAppDraftHistory,
  type MiniAppDraftRequest,
  MiniAppExportRequest,
  MiniAppIndex,
  MiniAppMount,
  MiniAppRenewed,
  MiniAppRpcReply,
  type MiniAppScope,
  miniAppLimits,
  sameAppScope,
} from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { getRuntimeConfig } from "./config";
import type { HostTransport } from "./mini-app-dispatch";
import { type ConnectMount, createMiniAppMount, type LostMount } from "./mini-app-mount";
import { useMe } from "./queries";
import { installedTransfer, workspaceFetch } from "./workspace-transfer";

export const miniAppPath = "/api/v1/mini-apps";
const drafts = miniAppPath + "/drafts";

export function draftLink(appId: string, versionId: string) {
  return "/mini-apps/" + Id.parse(appId) + "?draft=" + Id.parse(versionId);
}
export const draftSourceUrl = (versionId: string) =>
  getRuntimeConfig().apiUrl + drafts + "/" + Id.parse(versionId) + "/source";

export function useAppDrafts(enabled: boolean) {
  const viewer = useMe().data?.user.id;
  return useQuery({
    queryKey: ["mini-apps", viewer, "drafts"],
    enabled: enabled && !!viewer,
    retry: false,
    gcTime: 0,
    queryFn: ({ signal }) => api.get(drafts, { signal, schema: MiniAppDraftHistory }),
  });
}
export function useAppDraft(appId: string, id: string, enabled: boolean) {
  const viewer = useMe().data?.user.id;
  return useQuery({
    queryKey: ["mini-apps", viewer, appId, "draft", id],
    enabled: enabled && !!viewer,
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchInterval: miniAppLimits.publicCheckMs,
    queryFn: async ({ signal }) => {
      const draft = await api.get(drafts + "/" + Id.parse(id), { signal, schema: MiniAppDraft });
      if (draft.appId !== appId || draft.versionId !== id) throw new Error("This app is unavailable.");
      return draft;
    },
  });
}
export function createAppDraft(body: MiniAppDraftRequest) {
  return api.post(drafts, { body, schema: MiniAppDraft });
}
export function discardAppDraft(id: string) {
  return api.post(drafts + "/" + Id.parse(id) + "/discard", { body: {}, schema: MiniAppDone });
}

// Never put source in the query cache. This is the same inert attachment the owner can explicitly download.
export async function loadDraftSource(draft: MiniAppDraft, signal: AbortSignal) {
  const response = await workspaceFetch(draftSourceUrl(draft.versionId), {
    credentials: "include",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/plain"))
    throw new Error("Source unavailable");
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > miniAppLimits.sourceBytes)
    throw new Error("Source unavailable");
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
  if (hash !== draft.sourceHash) throw new Error("Source unavailable");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

const authOptions = {
  gcTime: 0,
  retry: false,
  refetchOnMount: "always",
  refetchInterval: miniAppLimits.publicCheckMs,
} as const;
export function useAppIndex(enabled: boolean) {
  const me = useMe().data;
  return useQuery({
    ...authOptions,
    queryKey: ["mini-apps", me?.user.id, me?.sessionId, "index"],
    enabled: enabled && !!me?.user.id,
    queryFn: ({ signal }) => api.get(miniAppPath, { schema: MiniAppIndex, signal }),
  });
}
export function useAppDetails(appId: string, enabled: boolean) {
  const me = useMe().data;
  return useQuery({
    ...authOptions,
    queryKey: ["mini-apps", me?.user.id, me?.sessionId, appId, "details"],
    enabled: enabled && !!me?.user.id,
    queryFn: async ({ signal }) => {
      const value = await api.get(miniAppPath + "/" + Id.parse(appId), { schema: MiniAppDetails, signal });
      if (value.summary.scope.appId !== appId) throw new Error("This app is unavailable.");
      return value;
    },
  });
}

interface OpenOptions extends Omit<HostTransport, "send"> {
  connect: ConnectMount;
  scope: MiniAppScope;
  signal: AbortSignal;
  current: () => boolean;
  closed: (reason: LostMount) => void;
}

/** Deliberately outside React Query. Neither the handle nor live records may be cached or persisted. */
export async function openLiveApp(options: OpenOptions) {
  const { signal, scope, current } = options;
  const base = miniAppPath + "/" + Id.parse(scope.appId) + "/";
  const mount = await api.post(base + "mounts", { body: { scope }, signal, schema: MiniAppMount });
  if (!sameAppScope(scope, mount.scope) || !current() || signal.aborted)
    throw new Error("This app is unavailable.");
  const ref = { mountId: mount.mountId, handle: mount.handle, scope };
  const live = createMiniAppMount({
    ...options,
    mount,
    send: (body, signal) => api.post(base + "rpc", { body, signal, schema: MiniAppRpcReply }),
    renew: (signal) => api.post(base + "renew", { body: ref, signal, schema: MiniAppRenewed }),
    close: async () => {
      await api.post(base + "close", { body: ref, schema: MiniAppDone });
    },
  });
  signal.addEventListener("abort", live.close, { once: true });
  live.signal.addEventListener("abort", () => signal.removeEventListener("abort", live.close), {
    once: true,
  });
  await live.ready;
  if (live.signal.aborted || signal.aborted || !current()) {
    live.close();
    throw new Error("This app is unavailable.");
  }
  // Called exclusively by the trusted panel. The viewer receives neither this capability nor the bytes.
  async function exportCsv(collectionId: string, query: MiniAppExportRequest["query"], cancel: AbortSignal) {
    const combined = AbortSignal.any([live.signal, cancel, signal]);
    if (!current() || combined.aborted) throw new Error("Export unavailable");
    const response = await workspaceFetch(
      getRuntimeConfig().apiUrl + base + "export",
      {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: combined,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(MiniAppExportRequest.parse({ ...ref, collectionId, query })),
      },
      undefined,
      "mini-app.csv",
    );
    if (installedTransfer() && response.status === 204 && !combined.aborted && current()) return;
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/csv"))
      throw new Error("Export unavailable");
    const file = await response.blob();
    if (!file.size || file.size > miniAppLimits.exportBytes || combined.aborted || !current())
      throw new Error("Export unavailable");
    const url = URL.createObjectURL(file);
    try {
      const link = document.createElement("a");
      link.download = "mini-app.csv";
      link.href = url;
      link.rel = "noopener";
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
  return { ...live, exportCsv };
}
