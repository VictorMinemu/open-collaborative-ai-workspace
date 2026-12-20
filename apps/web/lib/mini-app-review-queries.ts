"use client";

import {
  Id,
  MiniAppDone,
  MiniAppHistory,
  type MiniAppImpactRequest,
  MiniAppReview,
  type MiniAppScope,
  miniAppLimits,
} from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { miniAppPath } from "./mini-app-queries";
import { useMe } from "./queries";

export function appPath(appId: string) {
  return miniAppPath + "/" + Id.parse(appId);
}
export function reviewPath(appId: string, id: string) {
  return appPath(appId) + "/reviews/" + Id.parse(id);
}
export function reviewHref(appId: string, id: string) {
  return "/mini-apps/" + Id.parse(appId) + "?review=" + Id.parse(id);
}

function exactReview(data: MiniAppReview, appId: string, previewId?: string) {
  if (data.appId !== appId || (previewId && data.previewId !== previewId))
    throw new Error("Review unavailable");
  return data;
}

export function useMiniAppReview(appId: string, id: string, enabled = true) {
  const viewer = useMe().data?.user.id;
  return useQuery({
    queryKey: ["mini-apps", viewer, appId, "review", id],
    enabled: !!viewer && enabled,
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchInterval: miniAppLimits.publicCheckMs,
    queryFn: async ({ signal }) =>
      exactReview(await api.get(reviewPath(appId, id), { schema: MiniAppReview, signal }), appId, id),
  });
}

export function useReleaseHistory(appId: string, enabled: boolean) {
  const viewer = useMe().data?.user.id;
  return useQuery({
    queryKey: ["mini-apps", viewer, appId, "history"],
    enabled: !!viewer && enabled,
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    queryFn: ({ signal }) => api.get(appPath(appId) + "/releases", { schema: MiniAppHistory, signal }),
  });
}

export async function previewChanges(appId: string, request: MiniAppImpactRequest, signal?: AbortSignal) {
  const review = exactReview(
    await api.post(appPath(appId) + "/impact", {
      body: request,
      schema: MiniAppReview,
      ...(signal ? { signal } : {}),
    }),
    appId,
  );
  if (
    review.status !== "preview" ||
    review.request.kind !== request.kind ||
    (request.kind === "release" && review.versionId !== request.versionId)
  )
    throw new Error("Review changed");
  return review;
}

export async function requestRelease(view: MiniAppReview) {
  const review = exactReview(
    await api.post(appPath(view.appId) + "/reviews", {
      schema: MiniAppReview,
      body: { previewId: view.previewId },
    }),
    view.appId,
    view.previewId,
  );
  if (!review.approvalId || review.status !== "pending" || view.digest !== review.digest)
    throw new Error("Review changed");
  return review;
}
export function withdrawRelease(view: Pick<MiniAppReview, "appId" | "previewId">) {
  return api.post(reviewPath(view.appId, view.previewId) + "/withdraw", { schema: MiniAppDone, body: {} });
}
export function unpublishRelease(scope: MiniAppScope) {
  return api.post(appPath(scope.appId) + "/unpublish", { schema: MiniAppDone, body: { scope } });
}

export function reviewError(error: unknown) {
  if (!isApiError(error)) return "This app is unavailable.";
  if (error.isNetwork) return "Check your connection and review the changes again.";
  if (error.code === "mini_app_limit") return "This change exceeds the app limit.";
  if (error.code === "mini_app_quorum_unavailable") return "This review needs more eligible administrators.";
  if (error.code === "mini_app_unsupported")
    return "Check the field mappings and required defaults before reviewing.";
  if (error.status === 409) return "The data changed after this preview.";
  return "This app is unavailable.";
}
