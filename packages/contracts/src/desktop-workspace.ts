import { z } from "zod";
import { browserLivePath } from "./browser";
import type { ConnectorLoopbackCommand } from "./connectors";
import { WorkspaceTransferRequest } from "./desktop-transfer";
import { workLivePath } from "./work-browser";
import { workTerminalPath } from "./work-terminals";

export {
  WORKSPACE_CHUNK_BYTES,
  WorkspaceTransferChunk,
  WorkspaceTransferMetadata,
  WorkspaceTransferRequest,
  type WorkspaceTransferStep,
} from "./desktop-transfer";

import { WorkspaceOperationRequest, WorkspaceViewer } from "./desktop-operations";

export {
  type RawUpload,
  typedWorkspaceRoute,
  WORKSPACE_GENERIC_DENYLIST,
  type WorkspaceOperation,
  WorkspaceViewer,
  workspaceOperation,
  workspaceViewerKey,
} from "./desktop-operations";

import { RequestPasswordResetRequest, SignInRequest } from "./identity";

/** This is the document origin. The API address always comes from the installed workspace's configuration. */
export const INSTALLED_WORKSPACE_ORIGIN = "ocw-app://workspace";
export const WorkspaceHistory = z.strictObject({
  version: z.literal(1),
  viewer: z.string().max(128),
  href: z.string().max(2048),
});

const read = { method: z.literal("GET") };
const write = { method: z.literal("POST"), contentType: z.literal("application/json") };

/** No URL resolution, request headers, callback destinations or token operations from a renderer. */
export const WorkspaceAuthRequest = z.discriminatedUnion("path", [
  z.strictObject({ ...read, path: z.literal("/api/v1/setup/status") }),
  z.strictObject({ ...read, path: z.literal("/api/v1/auth/capabilities") }),
  z.strictObject({ ...read, path: z.literal("/api/v1/me") }),
  z.strictObject({ ...write, path: z.literal("/api/auth/sign-in/email"), body: SignInRequest.strict() }),
  z.strictObject({ ...write, path: z.literal("/api/auth/sign-out"), body: z.strictObject({}) }),
  z.strictObject({
    ...write,
    path: z.literal("/api/v1/password-reset/request"),
    body: RequestPasswordResetRequest.strict(),
  }),
]);
export const WorkspaceRequest = z.union([
  WorkspaceAuthRequest,
  WorkspaceOperationRequest,
  WorkspaceTransferRequest,
]);
export type WorkspaceRequest = z.infer<typeof WorkspaceRequest>;
export interface WorkspaceReply {
  status: number;
  data: unknown;
}
const connection = { id: z.uuid() };
/**
 * ADR-0153: a live view of a bot's page or of a Work Zone session's page, or (ADR-0203) the person's terminal. A kind and an id, never a URL: main builds
 * the address and proves the session itself.
 */
export const WorkspaceLiveTarget = z.strictObject({
  kind: z.enum(["browser", "work_browser", "work_terminal"]),
  id: z.uuid(),
});
export type WorkspaceLiveTarget = z.infer<typeof WorkspaceLiveTarget>;
const LIVE_ROUTE =
  /^\/api\/v1\/live\/(?:browser|work-browser|work-terminal)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The API path of a live view. */
export const workspaceLivePath = (t: WorkspaceLiveTarget): string =>
  t.kind === "browser"
    ? browserLivePath(t.id)
    : t.kind === "work_browser"
      ? workLivePath(t.id)
      : workTerminalPath(t.id);
/** True for exactly those live paths: no query, no other route. */
export const isWorkspaceLivePath = (path: string): boolean => LIVE_ROUTE.test(path);
/** The live views and terminals one window may hold open at once. */
export const WORKSPACE_LIVE_MAX = 8;
/** The largest live frame main hands to a window (an uncompressed 1280×800 page is far below it as JPEG). */
export const WORKSPACE_LIVE_FRAME_BYTES = 4 * 1024 * 1024;
export const WorkspaceSocketCommand = z.discriminatedUnion("op", [
  // Without `live`, the workspace's realtime connection.
  z.strictObject({
    ...connection,
    op: z.literal("open"),
    viewer: WorkspaceViewer,
    live: WorkspaceLiveTarget.optional(),
  }),
  z.strictObject({ ...connection, op: z.literal("send"), data: z.string().min(1).max(65536) }),
  // `lost`: the window gave a silent live connection up, which is not a person closing the view.
  z.strictObject({ ...connection, op: z.literal("close"), lost: z.literal(true).optional() }),
]);
export type WorkspaceSocketCommand = z.infer<typeof WorkspaceSocketCommand>;
export const WorkspaceSocketEvent = z.discriminatedUnion("op", [
  z.strictObject({ ...connection, op: z.literal("open") }),
  z.strictObject({ ...connection, op: z.literal("message"), data: z.string().min(1).max(262144) }),
  z.strictObject({
    ...connection,
    op: z.literal("close"),
    code: z.union([z.literal(1006), z.literal(4401)]),
  }),
  // Live views only: one JPEG frame, and their final close codes (`ended`, `no_permission`).
  z.strictObject({
    ...connection,
    op: z.literal("frame"),
    data: z
      .instanceof(Uint8Array)
      .refine((v) => v.byteLength > 0 && v.byteLength <= WORKSPACE_LIVE_FRAME_BYTES),
  }),
  z.strictObject({
    ...connection,
    op: z.literal("ended"),
    code: z.union([z.literal(1000), z.literal(4403)]),
  }),
]);
export type WorkspaceSocketEvent = z.infer<typeof WorkspaceSocketEvent>;

export interface WorkspaceBridge {
  readonly viewer?: WorkspaceViewer;
  request(input: WorkspaceRequest): Promise<WorkspaceReply>;
  socket(command: WorkspaceSocketCommand): Promise<boolean>;
  subscribe(listener: (event: WorkspaceSocketEvent) => void): () => void;
  /**
   * ADR-0116: main's one-shot 127.0.0.1 listener for an installed connector sign-in. `prepare` answers
   * `{ port, flowToken }`, `await` a `ConnectorLoopbackResult`; anything else answers null. Absent on older builds.
   */
  connectorLoopback?(command: ConnectorLoopbackCommand): Promise<unknown>;
}
