"use client";
import { PRIVATE_CONFIRMATION_HEADER, type PrivateAction, PrivateActionProof } from "@ocw/contracts";
import { ApiRequestError, api, type Schema } from "./api";
import { getRuntimeConfig } from "./config";

/** Direct human requests. Never enter the query/mutation cache, service-worker retry queue or redirect handling. */
export async function privateRequest<T>(
  path: `/api/v1/${string}`,
  schema: Schema<T>,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    proof?: string;
    signal?: AbortSignal | undefined;
    file?: Blob;
    headers?: Record<string, string>;
  },
): Promise<T> {
  const { apiUrl, workspace } = getRuntimeConfig();
  const { proof, body, file, signal, method = "POST" } = options;
  if (workspace && /^\/api\/v1\/me\/exports(?:[/?]|$)/.test(path)) {
    // Keep direct owner actions out of caches. Neither the receipt nor its
    // form is a renderer request in an installed workspace.
    if (!proof && !file && !options.headers) {
      if (
        method === "GET" &&
        body === undefined &&
        (path === "/api/v1/me/exports" || path.startsWith("/api/v1/me/exports/choices?"))
      )
        return api.get(path, { signal, schema });
      if (method === "POST" && (path === "/api/v1/me/exports" || path.endsWith("/cancel")))
        return api.post(path, { body, signal, schema });
    }
    throw new Error("Unsupported export operation");
  }
  if (
    workspace &&
    method === "GET" &&
    !proof &&
    !file &&
    body === undefined &&
    !options.headers &&
    /^\/api\/v1\/files\/shared(?:\?|\/|$)/.test(path)
  )
    return api.get(path, { signal, schema });
  if (
    workspace &&
    method === "POST" &&
    path === "/api/v1/files/preview-token" &&
    !proof &&
    !file &&
    !options.headers
  )
    return api.post(path, { body, signal, schema });
  const headers: Record<string, string> = { ...options.headers };
  if (proof) headers[PRIVATE_CONFIRMATION_HEADER] = proof;
  if (file || body !== undefined)
    headers["content-type"] = file ? "application/octet-stream" : "application/json";
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers,
    body: file ?? (body !== undefined ? JSON.stringify(body) : undefined),
    signal,
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    credentials: "include",
  });
  if (!res.ok) {
    const message =
      res.status === 409
        ? "This changed. Review the latest version."
        : res.status === 403
          ? "Unable to verify this change. Confirm it again."
          : "The change could not be completed.";
    throw new ApiRequestError(res.status, "private_action_failed", message);
  }
  try {
    return schema.parse(await res.json());
  } catch {
    throw new Error("Unable to confirm the result. Check the current status.");
  }
}

export async function verifyPrivateAction(
  action: PrivateAction,
  currentPassword: string,
  signal: AbortSignal,
): Promise<string> {
  const result = await privateRequest("/api/v1/me/private-actions", PrivateActionProof, {
    body: { action, currentPassword },
    signal,
  });
  if (signal.aborted || Date.parse(result.expiresAt) <= Date.now()) throw new Error("Verification expired.");
  return result.proof;
}
