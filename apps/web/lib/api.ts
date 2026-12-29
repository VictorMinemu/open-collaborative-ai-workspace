import {
  ApiError,
  INSTALLED_WORKSPACE_ORIGIN,
  WorkspaceAuthRequest,
  type WorkspaceReply,
  WorkspaceRequest,
  type WorkspaceViewer,
  workspaceOperation,
} from "@ocw/contracts";
import { getRuntimeConfig } from "./config";
import { trackWorkWrite, workDenialMessage } from "./work-session-rights";
import { workspaceUpload } from "./workspace-transfer";

/** Anything with a Zod-style `parse` (every schema exported by @ocw/contracts). */
export interface Schema<T> {
  parse(data: unknown): T;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  /** `error.details` of the API body, when it sent one (e.g. the current card of a 409 version conflict). */
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** The browser could not reach the API at all (down, wrong URL, CORS). */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export function isApiError(err: unknown, status?: number): err is ApiRequestError {
  return err instanceof ApiRequestError && (status === undefined || err.status === status);
}

/** The API could not check the session (503 `auth_unavailable`): the person is still signed in, a retry works. */
export const AUTH_UNAVAILABLE_TEXT = "The server could not check your session. Try again.";

/** Something between us and the API answered in its place: the workspace is restarting or being updated. */
export const SERVER_UNAVAILABLE = "server_unavailable";
export const SERVER_UNAVAILABLE_TEXT =
  "The workspace isn't answering right now. It may be updating. Try again in a moment.";

/**
 * The request got no answer from the API: no network, a proxy's own page while the API restarts, or an API that
 * cannot check sessions yet. It is not a refusal, so the same request can be sent again. A 5xx with an API code is an
 * answer and is not included.
 */
export function isUnavailable(err: unknown): err is ApiRequestError {
  return (
    err instanceof ApiRequestError &&
    (err.isNetwork || err.code === SERVER_UNAVAILABLE || err.code === "auth_unavailable")
  );
}

/**
 * The error of an answer without one of the API's own bodies. The API always explains itself in JSON, so a 5xx, or a
 * page from a proxy that lost its upstream (Traefik answers 404), is not its answer.
 */
export function bareResponseError(status: number, foreign = false): ApiRequestError {
  if (status >= 500 || (foreign && status === 404))
    return new ApiRequestError(status, SERVER_UNAVAILABLE, SERVER_UNAVAILABLE_TEXT);
  return new ApiRequestError(status, `http_${status}`, "That didn't work. Try again.");
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiRequestError) {
    if (err.isNetwork) return "Can't reach the server. Check that the API is running.";
    if (err.code === "auth_unavailable") return AUTH_UNAVAILABLE_TEXT;
    return err.message;
  }
  return err instanceof Error ? err.message : "Something went wrong";
}

let unauthorizedHandler: (() => void) | null = null;

/**
 * The app's one reaction to a 401 from a REST call (providers.tsx: re-check `/me`, whose 401 makes the workspace
 * guard open sign-in). Not called for `/me` itself nor better-auth's routes, where a 401 is the answer (a wrong
 * password). Returns the function that removes it.
 */
export function setUnauthorizedHandler(handler: () => void): () => void {
  unauthorizedHandler = handler;
  return () => {
    if (unauthorizedHandler === handler) unauthorizedHandler = null;
  };
}

const answersWith401 = (path: string) => path === "/api/v1/me" || path.startsWith("/api/auth/");

interface RequestOptions<T> {
  body?: unknown;
  schema?: Schema<T>;
  signal?: AbortSignal;
}

/** What goes on the wire: the body as sent and its content type (none for a bodiless call). */
interface Outgoing {
  body?: BodyInit;
  contentType?: string;
  /** Installed private actions only: the one-use proof main sends as the confirmation header. */
  confirmation?: string;
  /** Installed raw uploads only: the operation's fixed extra headers, checked again in main. */
  headers?: Record<string, string>;
}

interface RawRequestOptions<T> {
  body: Blob;
  contentType: string;
  schema?: Schema<T>;
  signal?: AbortSignal;
}

/** Installed requests fail locally when the operation or its input is unavailable. */
function invalidWorkspaceRequest() {
  return new ApiRequestError(
    400,
    "invalid_workspace_request",
    "The desktop app couldn't prepare this request.",
  );
}

/** Keep the client query default for transport failures. Retrying the same rejected input cannot help. */
export function retryInstalledQuery(failureCount: number, error: unknown): boolean {
  if (
    isApiError(error) &&
    (error.code === "unsupported_workspace_operation" || error.code === "invalid_workspace_request")
  )
    return false;
  return failureCount < 3;
}

const unsupportedWorkspaceOperation = () =>
  new ApiRequestError(
    405,
    "unsupported_workspace_operation",
    "This action isn't available in the desktop app.",
  );

/** ADR-0116: a fixed raw member upload goes through main's byte transfer with one of its exact types. */
function workspaceRaw(method: string, path: string, outgoing: Outgoing, signal: AbortSignal | undefined) {
  const raw = method === "POST" ? workspaceOperation(method, path)?.raw : undefined;
  if (!raw || !(outgoing.body instanceof Blob)) throw unsupportedWorkspaceOperation();
  // The API reads only the type itself (codec parameters aside).
  const type = (outgoing.contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
  if (!raw.types.includes(type) || !outgoing.body.size || outgoing.body.size > raw.maxBytes)
    throw invalidWorkspaceRequest();
  return workspaceUpload(path, outgoing.body, type, {
    signal,
    ...(outgoing.confirmation !== undefined ? { confirmation: outgoing.confirmation } : {}),
    ...(outgoing.headers ? { headers: outgoing.headers } : {}),
  });
}

function prepareWorkspaceRequest(
  method: string,
  path: string,
  outgoing: Outgoing,
  viewer: WorkspaceViewer | undefined,
): WorkspaceRequest {
  const op = workspaceOperation(method, path);
  if (
    (outgoing.body !== undefined && typeof outgoing.body !== "string") ||
    outgoing.headers !== undefined ||
    (!op &&
      !WorkspaceAuthRequest.options.some(
        ({ shape }) => shape.method.value === method && shape.path.value === path,
      ))
  )
    throw unsupportedWorkspaceOperation();
  try {
    return WorkspaceRequest.parse({
      method,
      path,
      ...(op?.scope === "member" ? { viewer } : {}),
      ...(outgoing.confirmation !== undefined ? { confirmation: outgoing.confirmation } : {}),
      ...(outgoing.body === undefined
        ? {}
        : { contentType: outgoing.contentType, body: JSON.parse(outgoing.body) }),
    });
  } catch {
    throw invalidWorkspaceRequest();
  }
}

/** A read that takes longer is stuck (a connection that died without closing); the query tries again. */
export const READ_TIMEOUT_MS = 60_000;

/** Ends the wait when `signal` fires, also where the call itself cannot be cancelled (the installed app's bridge). */
function abandonable<T>(call: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return call;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    call.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

async function transport<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiRequestError(0, "network_error", "Can't reach the server");
  }
}

async function request<T>(method: string, path: string, opts: RequestOptions<T> = {}): Promise<T> {
  let outgoing: Outgoing = {};
  if (opts.body !== undefined) {
    try {
      outgoing = { body: JSON.stringify(opts.body), contentType: "application/json" };
    } catch (err) {
      if (getRuntimeConfig().workspace) throw invalidWorkspaceRequest();
      throw err;
    }
  }
  if (method !== "GET") return trackWorkWrite(path, send(method, path, outgoing, opts.schema, opts.signal));
  const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
  return send(
    method,
    path,
    outgoing,
    opts.schema,
    opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline,
  );
}

/** One call: the same errors and parsing for JSON bodies and raw ones (`api.postRaw`). */
export async function send<T>(
  method: string,
  path: string,
  outgoing: Outgoing,
  schema: Schema<T> | undefined,
  signal: AbortSignal | undefined,
): Promise<T> {
  const { apiUrl, workspace } = getRuntimeConfig();
  let res: Response;
  if (workspace) {
    signal?.throwIfAborted();
    if (apiUrl !== INSTALLED_WORKSPACE_ORIGIN) throw invalidWorkspaceRequest();
    let reply: WorkspaceReply;
    if (outgoing.body instanceof Blob) {
      const upload = workspaceRaw(method, path, outgoing, signal);
      reply = await transport(() => upload);
    } else {
      const input = prepareWorkspaceRequest(method, path, outgoing, workspace.viewer);
      reply = await transport(() => abandonable(workspace.request(input), signal));
    }
    signal?.throwIfAborted();
    // A 204 carries no body (ADR-0116 forwards it as such).
    res =
      reply.status === 204
        ? new Response(null, { status: 204 })
        : Response.json(reply.data, { status: reply.status });
  } else {
    res = await transport(() =>
      fetch(`${apiUrl}${path}`, {
        method,
        credentials: "include",
        ...(path.startsWith("/api/v1/messaging/") ||
        path.startsWith("/api/v1/me/meetings/") ||
        path === "/api/v1/devices/enrollments" ||
        path === "/api/v1/devices/enroll" ||
        path === "/api/v1/devices/pairings" ||
        path.startsWith("/api/v1/devices/pairings/")
          ? { cache: "no-store" as const, redirect: "error" as const, referrerPolicy: "no-referrer" as const }
          : {}),
        headers: outgoing.contentType !== undefined ? { "content-type": outgoing.contentType } : undefined,
        body: outgoing.body,
        signal,
      }),
    );
  }

  // The body can stall after its headers, and a deadline that fires here is still "no answer".
  const text = await transport(() => res.text());
  let json: unknown = null;
  let foreign = false;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      foreign = true;
    }
  }

  if (!res.ok) {
    if (res.status === 401 && !answersWith401(path)) unauthorizedHandler?.();
    const parsed = ApiError.safeParse(json);
    if (parsed.success) {
      const { code, message, details } = parsed.data.error;
      const refusal =
        res.status === 403 && method !== "GET"
          ? workDenialMessage(path, (json as { error: { denialId?: unknown } }).error.denialId)
          : undefined;
      throw new ApiRequestError(res.status, code, refusal ?? message, details);
    }
    // better-auth style `{ message, code }` bodies.
    const loose = json as { message?: unknown; code?: unknown } | null;
    const bare = bareResponseError(res.status, foreign);
    if (typeof loose?.message !== "string") throw bare;
    throw new ApiRequestError(
      res.status,
      typeof loose.code === "string" ? loose.code : `http_${res.status}`,
      loose.message,
    );
  }

  if (!schema) return json as T;
  try {
    return schema.parse(json);
  } catch {
    throw new ApiRequestError(res.status, "invalid_response", "The server sent an unexpected response");
  }
}

export const api = {
  get: <T>(path: string, opts?: Omit<RequestOptions<T>, "body">) => request<T>("GET", path, opts),
  post: <T>(path: string, opts?: RequestOptions<T>) => request<T>("POST", path, opts),
  patch: <T>(path: string, opts?: RequestOptions<T>) => request<T>("PATCH", path, opts),
  put: <T>(path: string, opts?: RequestOptions<T>) => request<T>("PUT", path, opts),
  del: <T>(path: string, opts?: RequestOptions<T>) => request<T>("DELETE", path, opts),
  /** A raw body (an audio recording) with its own content type; the answer is parsed like every JSON call. */
  postRaw: <T>(path: string, opts: RawRequestOptions<T>) =>
    send<T>("POST", path, { body: opts.body, contentType: opts.contentType }, opts.schema, opts.signal),
};
