// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { SessionEditorClaimFrame, SessionFileSelection } from "./device-link";
import { RuntimeId } from "./session-events";

export const LOCAL_CONTROL_PROOF_MS = 5_000;
export const LOCAL_CONTROL_PENDING = 24;
export const LOCAL_CONTROL_RECENT_IDS = 512;

// Legacy callers can correlate their one-line reply. The authenticated
// protocol gives each call a fresh mandatory UUID outside its arguments.
const id = z.union([z.string(), z.number()]).optional();
const power = { instanceId: z.uuid(), issuedAt: z.int().positive() };
const digest = z.string().regex(/^[a-f0-9]{64}$/);
/** Only a supervised desktop may use its current pairing for a short-lived API nonce. */
export const ConfirmPromptOrigin = z.strictObject({
  cmd: z.literal("confirmPromptOrigin"),
  instanceId: z.uuid(),
  workspaceHash: digest,
  organizationId: z.uuid(),
  ownerUserId: z.uuid(),
  deviceId: z.uuid(),
  generation: z.int().positive(),
  challengeId: z.uuid(),
  operationId: z.uuid(),
  expiresAt: z.int().positive(),
});
export type ConfirmPromptOrigin = z.infer<typeof ConfirmPromptOrigin>;
/** Main and the supervised daemon only. No URL, executable, handle or login ID. */
export const LocalEditorOperation = SessionEditorClaimFrame.pick({
  kind: true,
  editor: true,
  sessionId: true,
  checkoutGeneration: true,
  operationId: true,
}).extend({
  path: SessionFileSelection.shape.path.refine((path) => !/[\p{Cf}\p{Zl}\p{Zp}]/u.test(path)),
  selectionExpiresAt: SessionFileSelection.shape.expiresAt,
});
export type LocalEditorOperation = z.infer<typeof LocalEditorOperation>;
export const LocalSessionEditor = LocalEditorOperation.extend({
  cmd: z.literal("sessionEditor"),
  instanceId: z.uuid(),
  workspaceHash: digest,
  organizationId: z.uuid(),
  ownerUserId: z.uuid(),
  deviceId: z.uuid(),
  generation: z.int().positive(),
  challengeId: z.uuid(),
  expiresAt: z.int().positive(),
  viewerDigest: digest,
});
export type LocalSessionEditor = z.infer<typeof LocalSessionEditor>;
export const LocalSessionEditorResult = z.strictObject({
  status: z.enum(["opened", "available", "unavailable"]),
});
export type LocalSessionEditorResult = z.infer<typeof LocalSessionEditorResult>;
export const LocalControlRequest = z.discriminatedUnion("cmd", [
  ConfirmPromptOrigin.extend({ id }),
  LocalSessionEditor.extend({ id }),
  z.strictObject({ id, cmd: z.literal("status") }),
  z.strictObject({ id, cmd: z.literal("suspend"), ...power }),
  z.strictObject({ id, cmd: z.literal("resume"), ...power }),
  z.strictObject({ id, cmd: z.literal("listProjects") }),
  z.strictObject({ id, cmd: z.literal("addProject"), path: z.string().min(1), name: z.string().optional() }),
  // ADR-0128: the folder chosen in the desktop's own picker; answered with the device's reference to it and its name.
  z.strictObject({ id, cmd: z.literal("offerFolder"), path: z.string().min(1).max(4096) }),
  z.strictObject({ id, cmd: z.literal("removeProject"), localId: z.string() }),
  // Reload from this device only. Neither command takes settings or account values.
  z.strictObject({ id, cmd: z.literal("reloadConfig") }),
  z.strictObject({ id, cmd: z.literal("reloadAccounts") }),
  z.strictObject({ id, cmd: z.literal("runtimeCheck") }),
  z.strictObject({ id, cmd: z.literal("runtimeUpdate"), runtime: RuntimeId }),
  // A late release may only end the specific hold that issued its receipt.
  z.strictObject({ id, cmd: z.literal("appUpdateHold"), drain: z.boolean() }),
  z.strictObject({ id, cmd: z.literal("appUpdateRelease"), holdId: z.uuid() }),
  z.strictObject({ id, cmd: z.literal("runsFromFolder"), folder: z.string().min(1).max(4096) }),
  // A guarded relaunch must still own the idle hold at the point of shutdown.
  z.strictObject({ id, cmd: z.literal("shutdown"), holdId: z.uuid().optional() }),
]);
export type LocalControlRequest = z.infer<typeof LocalControlRequest>;
type ArgumentsOnly<T> = T extends unknown ? Omit<T, "id"> : never;
export type LocalControlCommand = ArgumentsOnly<LocalControlRequest>;
// Keep existing unframed argument compatibility during migration. Protected
// requests have tighter bounds and carry a single ID in the outer frame.
const validText = (value: string, max: number) =>
  value.length > 0 && value.length <= max && !/[\0\r\n]/.test(value);
export const LocalControlCommand = LocalControlRequest.refine((value) => {
  if (Object.hasOwn(value, "id")) return false;
  switch (value.cmd) {
    case "addProject":
      return validText(value.path, 4096) && (value.name === undefined || validText(value.name, 512));
    case "offerFolder":
      return validText(value.path, 4096);
    case "removeProject":
      return validText(value.localId, 256);
    case "runsFromFolder":
      return validText(value.folder, 4096) && /^(?:\/|[a-z]:[/\\]|\\\\)/i.test(value.folder);
    default:
      return true;
  }
});
const context = z.strictObject({
  version: z.literal(1),
  installationId: z.uuid(),
  generation: z.int().positive(),
  role: z.enum(["desktop", "service"]),
  clientNonce: digest,
  expectedInstance: z.uuid().nullable(),
  expires: z.int().positive(),
  deadline: z.int().positive(),
  requestDigest: digest,
});
const challenge = z.strictObject({ instanceId: z.uuid(), serverNonce: digest });
const envelope = { id: z.uuid(), context };
const client = z.literal("client");
const server = z.literal("server");
// Management results vary by command. They may contain local project paths
// but never a credential or private authority, including inside a list.
function shareableResult(value: unknown) {
  let fields = 0;
  function inspect(node: unknown, depth: number): boolean {
    if (depth > 32 || ++fields > 65536) return false;
    if (node === null || typeof node === "boolean" || typeof node === "string") return true;
    if (typeof node === "number") return Number.isFinite(node);
    if (Array.isArray(node)) return node.every((entry) => inspect(entry, depth + 1));
    if (typeof node !== "object") return false;
    for (const [name, entry] of Object.entries(node)) {
      const key = name.replace(/[-_]/g, "").toLowerCase();
      if (
        /(?:password|passphrase|secret|token|privatekey|apikey|authorization|credential|cookie|signature|proof)$/.test(
          key,
        ) ||
        ["prototype", "proto", "constructor"].includes(key) ||
        !inspect(entry, depth + 1)
      )
        return false;
    }
    return true;
  }
  return inspect(value, 0);
}
export const LocalControlAnswer = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), result: z.unknown().refine(shareableResult) }),
  z.strictObject({ ok: z.literal(false), error: z.literal("runtime request failed") }),
]);
export type LocalControlAnswer = z.infer<typeof LocalControlAnswer>;
export const LocalControlInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("begin"), direction: client, ...envelope, tag: digest }),
  z.strictObject({
    type: z.literal("authorize"),
    direction: client,
    ...envelope,
    challenge,
    body: LocalControlCommand,
    tag: digest,
  }),
]);
export const LocalControlOutput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("challenge"), direction: server, ...envelope, challenge, tag: digest }),
  z.strictObject({
    type: z.literal("reply"),
    direction: server,
    ...envelope,
    challenge,
    replyDigest: digest,
    body: LocalControlAnswer,
    tag: digest,
  }),
]);

// A local address is never part of the Device Link. Keep this derivation pure
// so the desktop, daemon and scoped shims cannot choose different pipe names.
export const LOCAL_CONTROL_PIPE_PREFIX = "\\\\.\\pipe\\ocw-runtime-";
export const LOCAL_CONTROL_REQUEST_BYTES = 1024 * 1024;
export const LOCAL_CONTROL_REPLY_BYTES = 4 * LOCAL_CONTROL_REQUEST_BYTES;
export const LOCAL_CONTROL_ACTION_MS = 17 * 60_000;

export function localControlAddress(
  context: { platform: string; installation: string; account: string },
  sha256: (input: string) => string,
): string {
  const { platform, installation, account } = context;
  if (!installation || !account || /[\0\r\n]/.test(installation + account))
    throw new Error("Invalid local installation");
  if (platform === "win32") {
    if (
      !/^[a-z]:\\/i.test(installation) ||
      installation
        .slice(3)
        .split("\\")
        .some((part) => !part || /[.: ]$/.test(part) || part.includes(":"))
    )
      throw new Error("Invalid local installation");
    const identity = sha256(
      JSON.stringify(["ocw-control-v1", account.toLowerCase(), installation.toLowerCase()]),
    );
    if (!/^[0-9a-f]{64}$/.test(identity)) throw new Error("Invalid local installation");
    return LOCAL_CONTROL_PIPE_PREFIX + identity;
  }
  if (
    (platform !== "darwin" && platform !== "linux") ||
    !installation.startsWith("/") ||
    installation
      .split("/")
      .slice(1)
      .some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Invalid local installation");
  return `${installation}/runtime.sock`;
}
