import { z } from "zod";
import type { ConnectorLoopbackCommand } from "./connectors";
import { WorkspaceTransferRequest } from "./desktop-transfer";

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
export const WorkspaceSocketCommand = z.discriminatedUnion("op", [
  z.strictObject({ ...connection, op: z.literal("open"), viewer: WorkspaceViewer }),
  z.strictObject({ ...connection, op: z.literal("send"), data: z.string().min(1).max(65536) }),
  z.strictObject({ ...connection, op: z.literal("close") }),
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
]);
export type WorkspaceSocketEvent = z.infer<typeof WorkspaceSocketEvent>;

export interface WorkspaceBridge {
  readonly viewer?: WorkspaceViewer;
  request(input: WorkspaceRequest): Promise<WorkspaceReply>;
  socket(command: WorkspaceSocketCommand): Promise<boolean>;
  subscribe(listener: (event: WorkspaceSocketEvent) => void): () => void;
  /**
   * ADR-0115: main's one-shot 127.0.0.1 listener for an installed connector sign-in. `prepare` answers
   * `{ port, flowToken }`, `await` a `ConnectorLoopbackResult`; anything else answers null. Absent on older builds.
   */
  connectorLoopback?(command: ConnectorLoopbackCommand): Promise<unknown>;
}
