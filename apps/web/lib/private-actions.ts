"use client";
import { PRIVATE_CONFIRMATION_HEADER, type PrivateAction, PrivateActionProof } from "@ocw/contracts";
import { ApiRequestError, api, type Schema, send } from "./api";
import { getRuntimeConfig } from "./config";

function refusal(status: number) {
  const message =
    status === 409
      ? "This changed. Review the latest version."
      : status === 403
        ? "Unable to verify this change. Confirm it again."
        : "The change could not be completed.";
  return new ApiRequestError(status, "private_action_failed", message);
}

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
  if (workspace) {
    // ADR-0115: the same human request through main, bound to the original cookie session and exact viewer. The
    // proof travels as the confirmation header; a file goes only to a fixed raw upload with its fixed headers.
    if (options.headers && !file)
      throw new ApiRequestError(
        405,
        "unsupported_workspace_operation",
        "This action isn't available in the desktop app.",
      );
    let data: unknown;
    try {
      data = await send<unknown>(
        method,
        path,
        {
          ...(file
            ? { body: file, contentType: file.type || "application/octet-stream" }
            : body !== undefined
              ? { body: JSON.stringify(body), contentType: "application/json" }
              : {}),
          ...(proof ? { confirmation: proof } : {}),
          ...(options.headers ? { headers: options.headers } : {}),
        },
        undefined,
        signal,
      );
    } catch (error) {
      if (
        error instanceof ApiRequestError &&
        error.status >= 400 &&
        error.code !== "unsupported_workspace_operation" &&
        error.code !== "invalid_workspace_request"
      )
        throw refusal(error.status);
      throw error;
    }
    try {
      return schema.parse(data);
    } catch {
      throw new Error("Unable to confirm the result. Check the current status.");
    }
  }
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
  if (!res.ok) throw refusal(res.status);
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
