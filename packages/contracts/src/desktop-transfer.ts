import { z } from "zod";
import { IMPORT_LIMITS } from "./assistant-import";
import { WorkspaceViewer } from "./desktop-operations";
import { PrivateActionProof } from "./private-action";

export const WORKSPACE_CHUNK_BYTES = 48 * 1024;
const item = { id: z.uuid() };
const command = z.discriminatedUnion("op", [
  z.strictObject({
    ...item,
    op: z.literal("open"),
    method: z.enum(["GET", "POST", "PUT"]),
    path: z.string().max(2048),
    body: z.unknown().optional(),
    size: z.int().nonnegative().max(IMPORT_LIMITS.hardMaxBytes).optional(),
    textVersion: z.union([z.int().positive(), z.string().regex(/^[0-9a-f]{64}$/)]).optional(),
    /** ADR-0115 raw uploads only: one of the operation's fixed types, its proof and its fixed extra headers. */
    contentType: z.string().max(128).optional(),
    confirmation: PrivateActionProof.shape.proof.optional(),
    headers: z
      .record(z.string().regex(/^x-ocw-[a-z-]{1,48}$/), z.string().max(4096))
      .refine((headers) => Object.keys(headers).length <= 4)
      .optional(),
  }),
  z.strictObject({ ...item, op: z.literal("write"), bytes: z.base64().min(4).max(65536) }),
  z.strictObject({ ...item, op: z.literal("finish") }),
  z.strictObject({ ...item, op: z.literal("read") }),
  z.strictObject({
    ...item,
    op: z.literal("save"),
    expectedBytes: z.int().nonnegative().optional(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(180)
      .regex(/^[^\\/:*?"<>|\p{Cc}\p{Cf}]+$/u)
      .refine((name) => !name.startsWith(".") && !name.endsWith(".")),
  }),
  z.strictObject({ ...item, op: z.literal("cancel") }),
]);

// An IPC command only. The API never recognizes this path as an installed route.
export const WorkspaceTransferRequest = z.strictObject({
  method: z.literal("POST"),
  path: z.literal("/workspace/transfer"),
  viewer: WorkspaceViewer,
  body: command,
});
export type WorkspaceTransferRequest = z.infer<typeof WorkspaceTransferRequest>;
export type WorkspaceTransferStep = z.infer<typeof command>;

export const WorkspaceTransferMetadata = z.strictObject({
  type: z.string().regex(/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/),
  noStore: z.boolean(),
});
export const WorkspaceTransferChunk = z.discriminatedUnion("done", [
  z.strictObject({ done: z.literal(true) }),
  z.strictObject({ done: z.literal(false), bytes: z.base64().max(65536) }),
]);
