// Client for the daemon's local control socket (`<OCW_HOME>/runtime.sock`, JSON lines). The
// desktop app talks to the daemon ONLY through this socket — never a TCP port.

import { createHash } from "node:crypto";
import {
  ConfirmPromptOrigin,
  LOCAL_CONTROL_PROOF_MS,
  type LocalControlCommand,
  LocalEditorOperation,
  LocalSessionEditor,
  LocalSessionEditorResult,
  type PromptOriginChallenge,
  PromptOriginReceiptFrame,
  WorkSessionEditorChallenge,
  WorkspaceViewer,
  workspaceViewerKey,
} from "@ocw/contracts";
import {
  type AuthenticatedAnswer,
  controlExchange,
  type LocalControlAuthority,
} from "@ocw/contracts/local-control-proof";
import { controlSocketPath, exchangeControlFrames } from "../../../local-runtime/src/singleton.js";
import { AppUpdateHoldAnswer, DaemonStatusPayload } from "../shared/ipc";

export { controlSocketPath };
export type ControlCommand = LocalControlCommand;
export class ControlError extends Error {}
/** Only a missing endpoint proves absence. A refused socket also needs a
 * matching dead process and the native lease before stale recovery. */
export class ControlAbsent extends ControlError {}
export class ControlRefused extends ControlError {}

/** Main retains the verified instance for a later ownership check. Only the
 * existing projected result may cross the renderer's IPC boundary. */
async function checkedRequest(
  source: LocalControlAuthority,
  socketPath: string,
  command: ControlCommand,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  let reply: AuthenticatedAnswer;
  try {
    const exchange = controlExchange(source, command, timeoutMs);
    reply = await exchangeControlFrames(socketPath, exchange, timeoutMs, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT")
      throw new ControlAbsent("runtime is not running");
    if ((error as NodeJS.ErrnoException | null)?.code === "ECONNREFUSED")
      throw new ControlRefused("runtime control unavailable");
    throw new ControlError("runtime control unavailable");
  }
  if (!reply.ok) throw new ControlError(reply.error);
  return reply;
}

export async function authenticatedControlStatus(
  source: LocalControlAuthority,
  socketPath: string,
  timeoutMs = 5000,
  signal?: AbortSignal,
) {
  const { instanceId, result } = await checkedRequest(
    source,
    socketPath,
    { cmd: "status" },
    timeoutMs,
    signal,
  );
  return { instanceId, result };
}

/** Bind the challenge to the desktop's verified owner. None of these fields is selected by IPC. */
export async function confirmDesktopPrompt(
  source: LocalControlAuthority & { instanceId: string },
  socketPath: string,
  api: string,
  owner: Pick<ConfirmPromptOrigin, "organizationId" | "ownerUserId" | "deviceId" | "generation">,
  challenge: PromptOriginChallenge,
  signal: AbortSignal,
) {
  const command = ConfirmPromptOrigin.parse({
    cmd: "confirmPromptOrigin",
    instanceId: source.instanceId,
    workspaceHash: createHash("sha256").update(new URL(api).origin).digest("hex"),
    ...owner,
    ...challenge,
  });
  const reply = await checkedRequest(source, socketPath, command, 5000, signal);
  const receipt = PromptOriginReceiptFrame.parse(reply.result);
  if (
    signal.aborted ||
    reply.instanceId !== source.instanceId ||
    !receipt.accepted ||
    receipt.challengeId !== command.challengeId ||
    receipt.operationId !== command.operationId
  )
    throw new ControlError("Prompt origin unavailable");
  return receipt;
}

/** Only the verified workspace main process holds the selected row, current
 * viewer and API intent. Send a digest of the viewer to the supervised host. */
export async function requestDesktopEditor(
  source: LocalControlAuthority & { instanceId: string },
  socketPath: string,
  api: string,
  owner: Pick<LocalSessionEditor, "organizationId" | "ownerUserId" | "deviceId" | "generation">,
  viewer: WorkspaceViewer,
  challenge: WorkSessionEditorChallenge,
  operation: LocalEditorOperation,
  signal: AbortSignal,
): Promise<LocalSessionEditorResult> {
  const unavailable = { status: "unavailable" } as const;
  try {
    const selected = LocalEditorOperation.parse(operation);
    const intent = WorkSessionEditorChallenge.parse(challenge);
    const current = WorkspaceViewer.parse(viewer);
    const { organizationId, ownerUserId, deviceId, generation } = owner;
    const { instanceId } = source;
    const remaining = intent.expiresAt - Date.now();
    if (
      signal.aborted ||
      remaining <= 0 ||
      remaining > 30_000 ||
      intent.expiresAt > Date.parse(selected.selectionExpiresAt) ||
      current.organizationId !== organizationId ||
      current.userId !== ownerUserId ||
      intent.operationId !== selected.operationId ||
      source.control()?.kind !== "desktop-control-v1"
    )
      return unavailable;
    const command = LocalSessionEditor.parse({
      cmd: "sessionEditor",
      instanceId,
      organizationId,
      ownerUserId,
      deviceId,
      generation,
      ...selected,
      challengeId: intent.challengeId,
      expiresAt: intent.expiresAt,
      workspaceHash: createHash("sha256").update(new URL(api).origin).digest("hex"),
      viewerDigest: createHash("sha256")
        .update(
          JSON.stringify(["ocw.session.editor.viewer.v1", selected.operationId, workspaceViewerKey(current)]),
        )
        .digest("hex"),
    });
    const reply = await checkedRequest(
      source,
      socketPath,
      command,
      Math.min(remaining, LOCAL_CONTROL_PROOF_MS),
      signal,
    );
    const result = LocalSessionEditorResult.parse(reply.result);
    if (
      signal.aborted ||
      Date.now() >= intent.expiresAt ||
      source.instanceId !== instanceId ||
      reply.instanceId !== instanceId ||
      workspaceViewerKey(current) !== workspaceViewerKey(viewer) ||
      owner.deviceId !== deviceId ||
      owner.generation !== generation ||
      owner.organizationId !== organizationId ||
      owner.ownerUserId !== ownerUserId ||
      source.control()?.kind !== "desktop-control-v1" ||
      result.status !== (selected.kind === "editorOpen" ? "opened" : "available")
    )
      return unavailable;
    return result;
  } catch {
    return unavailable;
  }
}

/** Only the main process binds this client. A protected call has no plain retry. */
export function authenticatedControlRequest(source: LocalControlAuthority) {
  return async (
    socketPath: string,
    command: ControlCommand,
    timeoutMs = 5000,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const reply = await checkedRequest(source, socketPath, command, timeoutMs, signal);
    return reply.result;
  };
}

/** The update's idle hold (`appUpdateHold` without drain) on one verified instance: its id only when every gate
 * closed with nothing running, else null. Never drains, so a running turn is never cut. A lost answer is reconciled
 * only after proving no earlier hold was on, by releasing the hold the daemon then names. */
export async function requestIdleHold(
  source: LocalControlAuthority & { instanceId: string },
  socketPath: string,
): Promise<string | null> {
  const request = authenticatedControlRequest(source);
  const holdState = async () =>
    DaemonStatusPayload.parse(await request(socketPath, { cmd: "status" })).appUpdate;
  if ((await holdState())?.state !== "idle") return null;
  let answer: AppUpdateHoldAnswer;
  try {
    answer = AppUpdateHoldAnswer.parse(
      await request(socketPath, { cmd: "appUpdateHold", drain: false }, 15_000),
    );
  } catch {
    const lost = await holdState();
    if (lost?.holdId && lost.state !== "idle")
      await request(socketPath, { cmd: "appUpdateRelease", holdId: lost.holdId });
    return null;
  }
  if (answer.held && answer.running === 0 && answer.holdId) return answer.holdId;
  if (answer.holdId) await request(socketPath, { cmd: "appUpdateRelease", holdId: answer.holdId });
  return null;
}

/** Ends only the hold it names; never throws. */
export async function releaseIdleHold(
  source: LocalControlAuthority & { instanceId: string },
  socketPath: string,
  holdId: string,
): Promise<void> {
  await authenticatedControlRequest(source)(socketPath, { cmd: "appUpdateRelease", holdId }).catch(
    () => undefined,
  );
}
