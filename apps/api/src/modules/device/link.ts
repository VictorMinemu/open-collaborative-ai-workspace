import { randomUUID } from "node:crypto";
import {
  DEVICE_ISSUANCE_MARGIN_MS,
  DEVICE_PROOF_AUDIENCE,
  DEVICE_PROOF_VERSION,
  DEVICE_SOCKET_PROOF_MAX_BYTES,
  DEVICE_SOCKET_PROOF_TIMEOUT_MS,
  EventTypes,
  offersPromptOrigin,
  SocketChallengeFrame,
  SocketProofFrame,
  WORK_TERMINAL_FRAME_KIND,
} from "@ocw/contracts";
import { projects, tenantOf } from "@ocw/db";
import {
  DEVICE_LINK_PROTOCOL_VERSION,
  DEVICE_RESUME_TIMEOUT_MS,
  type DeviceProjectAnnouncement,
  DeviceToServerFrame,
  SESSION_FILE_LOOKUP_LIMITS,
  type ServerToDeviceFrame,
  SessionFilesResultFrame,
} from "@ocw/protocol";
import { and, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";
import type { App, Core } from "../../core";
import { randomToken, sha256Hex } from "../../lib/crypto";
import { createPermissionService } from "../organization";
import {
  authenticateDeviceJwt,
  claimDeviceSocket,
  DeviceAuthorityLost,
  isVerifiedDeviceSocket,
} from "./auth";
import { eventDeliveryId } from "./delivery-id";
import { secure } from "./device-grant";
import { verifySocketProof } from "./device-proof";
import type { DeviceHub } from "./hub";
import { startLimitKey } from "./pairing";
import { endFolderSharing } from "./project-grants";
import { confirmPromptOrigin } from "./prompt-origin";
import { bearerValue, looksLikeJwt } from "./token";

const IDLE_TIMEOUT_MS = 60_000;
const TOUCH_EVERY_MS = 30_000;
// Retain a burst of live snapshots while checking authority. At 256 KiB per frame this caps the queue at 8 MiB.
const MAX_PENDING_BROWSER_FRAMES = 32;
/** ADR-0203: past it all are dropped; the gap in their numbers makes each window ask for its screen again. */
const MAX_PENDING_TERMINAL_FRAMES = 1_024;

/** Anything that looks like a host path (POSIX, home, Windows drive, UNC, file URL). */
export function looksAbsolute(value: string): boolean {
  return /^(\/|~|[A-Za-z]:[\\/]|\\\\|file:)/i.test(value.trim());
}

/** Project announcements that may be stored: never an absolute path in any field (AGENTS principle 7). */
export function sanitizeAnnouncements(list: DeviceProjectAnnouncement[]): DeviceProjectAnnouncement[] {
  const out: DeviceProjectAnnouncement[] = [];
  for (const p of list) {
    if (
      p.localId.startsWith("folder:") ||
      looksAbsolute(p.localId) ||
      looksAbsolute(p.name) ||
      /[\\/]/.test(p.name)
    )
      continue;
    out.push({ ...p, gitRemote: p.gitRemote && looksAbsolute(p.gitRemote) ? null : p.gitRemote });
  }
  return out;
}

/** A `ws` message as one Buffer (it may arrive as a Buffer, an ArrayBuffer or fragments). */
function asBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** An error's name only (never its message, which could echo frame bytes). */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/** Authenticate the signed pairing and resolve device.link before the upgrade.
 * Every connector must prove possession on this socket before sending hello. */
export function registerDeviceLink(app: App, core: Core, hub: DeviceHub): void {
  const perms = createPermissionService(core);
  app.get(
    "/runtime/ws",
    {
      websocket: true,
      config: {
        authz: "device",
        rateLimit: {
          max: 60,
          timeWindow: "1 minute",
          keyGenerator: (req: FastifyRequest) => `device-socket:${startLimitKey(req.ip)}`,
        },
      },
      schema: { hide: true },
      onRequest: async (req, reply) => {
        const token = bearerValue(req.headers);
        // ADR-0104: an unbound legacy JWT is admitted only in transition mode, without a socket proof.
        // Both paths keep the transport requirement (HTTPS, or loopback-only plain HTTP).
        let found =
          looksLikeJwt(token) && req.headers.origin === undefined && !req.url.includes("?")
            ? await authenticateDeviceJwt(core, perms, req, token, "socket", { legacy: true })
            : null;
        if (found && !secure(req, core)) found = null;
        if (!found || !isVerifiedDeviceSocket(found) || (!found.legacy && !req.deviceSocketKey)) {
          req.device = undefined;
          return reply.code(401).send({ error: { code: "unauthorized", message: "Invalid device token" } });
        }
        req.device = found;
      },
    },
    (socket: WebSocket, req: FastifyRequest) => {
      const device = req.device;
      if (!isVerifiedDeviceSocket(device) || (!device.legacy && !req.deviceSocketKey))
        return socket.close(4403, "device rejected");
      const log = req.log.child({ deviceId: device.deviceId });
      const key = req.deviceSocketKey;
      const deadline = Math.min(
        Date.now() + DEVICE_SOCKET_PROOF_TIMEOUT_MS - DEVICE_ISSUANCE_MARGIN_MS,
        device.expiresAt,
      );
      const token = bearerValue(req.headers);
      if (device.legacy) log.warn("legacy device link opened (OCW_ACCEPT_LEGACY_DEVICE_TOKEN)");
      // A legacy peer (ADR-0104) has no key to prove: it says hello first, as in v0.6.8.
      const challenge =
        device.legacy || !key
          ? null
          : SocketChallengeFrame.parse({
              type: "socket.challenge",
              challenge: {
                version: DEVICE_PROOF_VERSION,
                algorithm: "Ed25519",
                purpose: "socket",
                origin: new URL(core.env.OCW_PUBLIC_API_URL).origin,
                audience: DEVICE_PROOF_AUDIENCE,
                clientId: key.clientId,
                deviceId: device.deviceId,
                organizationId: device.organizationId,
                ownerUserId: device.ownerUserId,
                challengeId: randomUUID(),
                nonce: randomToken(32),
                expiresAt: deadline,
                fingerprint: key.fingerprint,
                generation: device.binding.generation,
                connectionId: device.binding.connectionId,
                protocolVersion: DEVICE_LINK_PROTOCOL_VERSION,
                jwtDigest: sha256Hex(token),
              },
            });
      const forgetPending = hub.watchPending(device, socket);
      let proven = challenge === null;
      const pending = () => socket.readyState === socket.OPEN && Date.now() < deadline;
      let helloDone = false;
      let promptOrigin = false;
      let resumeTimer: NodeJS.Timeout | undefined;
      let lastFrameAt = Date.now();
      let lastTouch = Date.now();
      let chain: Promise<void> = Promise.resolve();
      const browserFrames: Buffer[] = [];
      const terminalFrames: Buffer[] = [];
      let checkingTerminal = false;
      // ADR-0203: output keeps its order, and none is dropped: the device sends a bounded window per connection.
      const flushTerminal = async () => {
        if (checkingTerminal) return;
        checkingTerminal = true;
        try {
          while (terminalFrames.length) {
            const allowed = await hub.withCurrentSocket(device, socket, () => {
              for (const bytes of terminalFrames.splice(0)) hub.terminalHandler?.onOutput(device, bytes);
            });
            if (!allowed) break;
          }
        } catch (err) {
          log.warn({ error: errorName(err) }, "terminal output failed");
        } finally {
          checkingTerminal = false;
          terminalFrames.length = 0;
        }
      };
      let checkingBrowser = false;

      // Keep one row check in flight outside the JSON chain. Start handlers in receive order under the lock,
      // releasing it without waiting for any consumer. Check authority even after a missed notification.
      const flushBrowser = async () => {
        if (checkingBrowser) return;
        checkingBrowser = true;
        try {
          while (browserFrames.length) {
            const allowed = await hub.withCurrentSocket(device, socket, () => {
              for (const bytes of browserFrames.splice(0)) {
                if (!hub.isReadySocket(device.deviceId, socket)) return;
                try {
                  const result = hub.browserHandler?.onBinary?.(device, bytes);
                  if (result)
                    result.catch((err: unknown) =>
                      log.warn({ error: errorName(err) }, "browser frame failed"),
                    );
                } catch (err) {
                  log.warn({ error: errorName(err) }, "browser frame failed");
                }
              }
            });
            if (!allowed) break;
          }
        } finally {
          checkingBrowser = false;
          browserFrames.length = 0;
        }
      };

      const send = (frame: ServerToDeviceFrame) => {
        if (socket.readyState === socket.OPEN && (!helloDone || hub.isCurrentSocket(device.deviceId, socket)))
          socket.send(JSON.stringify(frame));
      };

      const expiryTimer = device.legacy
        ? undefined
        : setTimeout(
            () => {
              socket.close(4401, "credential expired");
            },
            Math.max(0, device.expiresAt - Date.now()),
          );
      const helloTimer = setTimeout(
        () => {
          if (!helloDone) socket.close(4401, "handshake timeout");
        },
        Math.max(0, deadline - Date.now()),
      );
      const idleTimer = setInterval(() => {
        if (Date.now() - lastFrameAt > IDLE_TIMEOUT_MS) socket.terminate();
      }, 15_000);

      const handle = async (json: unknown, receivedAt: number, deliveryId?: string) => {
        if (socket.readyState !== socket.OPEN || (helloDone && !hub.isCurrentSocket(device.deviceId, socket)))
          return;
        if (helloDone && !(await hub.withCurrentSocket(device, socket))) return;
        if (json === undefined) {
          if (!helloDone) return socket.close(4426, "invalid handshake");
          return send({ type: "error", code: "bad_frame", message: "frames must be JSON" });
        }
        const type = (json as { type?: unknown } | null)?.type;
        if (type === "socket.proof" || type === "socket.challenge")
          return socket.close(4426, "unexpected proof");
        const parsed = DeviceToServerFrame.safeParse(json);
        if (!parsed.success) {
          if (!helloDone) return socket.close(4426, "invalid handshake");
          log.warn("invalid device frame");
          return send({ type: "error", code: "invalid_frame", message: "invalid device frame" });
        }
        const frame = parsed.data;
        if (!helloDone && frame.type !== "hello") return socket.close(4426, "hello required");
        if (frame.type !== "hello" && frame.type !== "resume" && !hub.isReadySocket(device.deviceId, socket))
          return send({ type: "error", code: "resume_required", message: "confirm inventory first" });
        switch (frame.type) {
          case "hello": {
            // A rejected peer can have another hello queued before the close handshake finishes.
            if (socket.readyState !== socket.OPEN) return;
            if (helloDone) {
              socket.close(4426, "duplicate hello");
              return;
            }
            if (frame.protocolVersion !== DEVICE_LINK_PROTOCOL_VERSION) {
              send({
                type: "error",
                code: "protocol_version",
                message: `server speaks Device Link v${DEVICE_LINK_PROTOCOL_VERSION}`,
              });
              socket.close(4426, "unsupported protocol version");
              return;
            }
            if (!proven || !pending()) return socket.close(4401, "handshake expired");
            const claimed = await claimDeviceSocket(core, perms, device, key, pending, () =>
              hub.ownsSocket(device.deviceId, socket),
            );
            if (!pending()) return socket.close(4401, "handshake expired");
            if (!claimed) return socket.close(4403, "device rejected");
            helloDone = true;
            promptOrigin = offersPromptOrigin(frame);
            clearTimeout(helloTimer);
            if (frame.resume) {
              resumeTimer = setTimeout(() => {
                if (
                  hub.isCurrentSocket(device.deviceId, socket) &&
                  !hub.isReadySocket(device.deviceId, socket)
                )
                  socket.close(4400, "resume timeout");
              }, DEVICE_RESUME_TIMEOUT_MS);
            }
            try {
              await hub.attach(device, socket, frame, claimed.previous);
            } finally {
              forgetPending();
            }
            return;
          }
          case "session.editor.claim":
            if (!hub.onSessionEditorClaim(core, perms, device, socket, frame))
              send({ type: "error", code: "invalid_frame", message: "invalid device frame" });
            return;
          case "prompt.origin.confirm": {
            const accepted = promptOrigin && (await confirmPromptOrigin(core, device, frame));
            await hub.withCurrentSocket(device, socket, () =>
              send({
                type: "prompt.origin.receipt",
                challengeId: frame.challengeId,
                operationId: frame.operationId,
                accepted,
              }),
            );
            return;
          }
          case "resume":
            await hub.resume(device, socket, frame);
            clearTimeout(resumeTimer);
            return;
          case "projects.sync":
            return syncProjects(frame.projects);
          case "park":
            // Never forward a receipt to another link or treat an ordered drain as suspension.
            if (!(await hub.park(device, socket, frame)))
              send({ type: "error", code: "park_unavailable", message: "park unavailable" });
            return;
          case "drain":
            // This callback runs on the ordered chain after all earlier
            // frame handlers. Never route the reply to a replacement link.
            return send({ type: "drain.ack", requestId: frame.requestId });
          case "heartbeat":
            if (Date.now() - lastTouch > TOUCH_EVERY_MS) {
              lastTouch = Date.now();
              await hub.touch(device);
            }
            return;
          case "ack":
            if (frame.checkoutConflict)
              return hub.onCheckoutConflict(device, frame.commandId, frame.checkoutConflict, socket);
            return hub.onAck(device, frame, socket);
          case "usage.receipt": {
            const accepted = await hub.sessionHandler?.onUsageReceipt?.(device, frame.receipt);
            await hub.withCurrentSocket(device, socket, () =>
              send({ type: "usage.ack", id: frame.receipt.id, accepted: accepted === true }),
            );
            return;
          }
          case "event":
            await hub.onEvent(device, frame, socket, deliveryId);
            if (
              frame.event.type === "prompt.completed" &&
              !(await hub.isEarlierDelivery(device, frame.sessionId, frame.event.promptId, deliveryId))
            ) {
              hub.workspaceOn(device.deviceId, socket)?.retire(frame.sessionId, true, frame.event.promptId);
              hub.connectorsOn(device.deviceId, socket)?.retire(frame.sessionId, true, frame.event.promptId);
            }
            return;
          case "workspace.mcp.call":
            // Bounded off-chain calls let stop, revocation and capability loss interrupt a slow operation.
            hub.workspaceOn(device.deviceId, socket)?.dispatchWorkspaceMcp(frame, receivedAt);
            return;
          case "connector.call":
            // Off-chain for the same reason, and because a call may wait minutes for a person's approval.
            hub.connectorsOn(device.deviceId, socket)?.dispatch(frame, receivedAt);
            return;
          case "diff.result":
            return hub.onDiffResult(device, frame);
          case "title.result":
            return hub.onTitleResult(device, frame);
          case "capabilities":
            hub.workspaceOn(device.deviceId, socket)?.capabilities(frame.workspaceMcp);
            hub.connectorsOn(device.deviceId, socket)?.capabilities(frame.connectorBridge);
            return hub.onCapabilities(device, frame);
          case "runtime.maintenance":
            return hub.onRuntimeMaintenance(device, frame);
          case "runtime.update.run":
            return hub.onRuntimeUpdateRun(device, frame);
          // 07.18 (D-07, PD-05): the work-session module decides whether the frame may act (its own session's account).
          case "session.account_limited":
            return hub.sessionHandler?.onAccountLimited?.(device, frame);
          // 07.27-31 (D-37, D-47): the work-session module accepts it only for its own session's planned bundle.
          case "session.skills.applied":
            return hub.sessionHandler?.onSkillsApplied?.(device, frame);
          // 07.18 (D-09, PD-09, PD-10): the account-pool module's handler; a method it lacks ignores the frame.
          case "account.usage":
            return hub.accountHandler?.onAccountUsage?.(device, frame);
          case "accounts.sync":
            return hub.accountHandler?.onAccountsSync?.(device, frame);
          case "account.login":
            return hub.accountHandler?.onAccountLogin?.(device, frame);
          case "terminal.report": // ADR-0203: the work-terminal module's
            return hub.terminalHandler?.onReport(device, frame);
          // 07.13 (D-14, D-20, PD-16, PD-25): the work-browser module's handler; a method it lacks ignores the frame.
          case "browser.event":
            return hub.browserHandler?.onBrowserEvent?.(device, frame);
          case "browser.focus":
            return hub.browserHandler?.onFocus?.(device, frame);
          case "browser.signin.load":
            // The answer goes on this socket only (P7), never through Redis or the command queue.
            return hub.browserHandler?.onSignInLoad?.(device, frame, (reply) => hub.replyOn(socket, reply));
          // 07.13.1.1 (D-07, PD-09): the work-session module decides the agent's rename; the answer goes on this socket only.
          case "session.rename":
            return hub.sessionToolHandler?.onSessionRename?.(
              device,
              frame,
              (reply) => hub.replyOn(socket, reply),
              receivedAt,
            );
          // 07.13.1.1.2 (D-06): the agent's settle, decided the same way; the answer goes on this socket only.
          case "session.settle":
            return hub.sessionToolHandler?.onSessionSettle?.(
              device,
              frame,
              (reply) => hub.replyOn(socket, reply),
              receivedAt,
            );
          // ADR-0158: the agent's child sessions, decided the same way; the answer goes on this socket only.
          case "session.child":
            return hub.sessionToolHandler?.onSessionChild?.(
              device,
              frame,
              (reply) => hub.replyOn(socket, reply),
              receivedAt,
            );
          // 07.22 (D-07, D-21): the work-session module accepts it only for a pending creation of this device.
          case "project.create.result":
            return hub.projectHandler?.onProjectCreateResult?.(device, frame);
          case "folders.list.result":
            return hub.onFoldersListResult(device, frame);
        }
      };

      const syncProjects = async (announced: DeviceProjectAnnouncement[]) => {
        const list = sanitizeAnnouncements(announced);
        const acked = await core.db.withTenant(
          { organizationId: device.organizationId, userId: device.ownerUserId },
          async (tx) => {
            const out: Array<{ localId: string; projectId: string }> = [];
            if (!(await hub.lockCurrentSocket(tx, device, socket))) return { projects: out, forget: [] };
            // ADR-0132: a folder its owner removed from OCW never comes back by itself; the device is told to drop it.
            const gone = new Set(
              list.length === 0
                ? []
                : (
                    await tx
                      .select({ localId: projects.localId })
                      .from(projects)
                      .where(
                        and(
                          eq(projects.deviceId, device.deviceId),
                          isNotNull(projects.forgottenAt),
                          inArray(
                            projects.localId,
                            list.map((p) => p.localId),
                          ),
                        ),
                      )
                  ).map((r) => r.localId),
            );
            for (const p of list) {
              if (gone.has(p.localId)) continue;
              // A sync never creates or promotes temporary folders. A converted folder retains the same local id.
              if (p.localId.startsWith("scratch_")) {
                const [converted] = await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(
                    and(
                      eq(projects.deviceId, device.deviceId),
                      eq(projects.localId, p.localId),
                      eq(projects.kind, "folder"),
                    ),
                  );
                if (!converted) continue;
              }
              // ADR-0128: a chosen folder whose creation the server did not finish stays unknown here. A sync knows
              // nothing of the audience its owner chose, so it may only refresh a row the creation already made.
              if (p.unconfirmed) {
                const [known] = await tx
                  .select({ id: projects.id })
                  .from(projects)
                  .where(and(eq(projects.deviceId, device.deviceId), eq(projects.localId, p.localId)));
                if (!known) continue;
              }
              const [row] = await tx
                .insert(projects)
                .values({
                  organizationId: device.organizationId,
                  deviceId: device.deviceId,
                  localId: p.localId,
                  name: p.name,
                  gitRemote: p.gitRemote,
                  defaultBranch: p.defaultBranch,
                  git: p.git ?? null,
                  createdBy: device.ownerUserId,
                })
                .onConflictDoUpdate({
                  target: [projects.deviceId, projects.localId],
                  setWhere: and(isNull(projects.folderPreparationId), isNull(projects.forgottenAt)),
                  set: {
                    name: p.name,
                    gitRemote: p.gitRemote,
                    defaultBranch: p.defaultBranch,
                    git: p.git ?? null,
                    removedAt: null,
                  },
                })
                .returning({ id: projects.id });
              if (row) out.push({ localId: p.localId, projectId: row.id });
            }
            const keep = list.map((p) => p.localId);
            const removed = await tx
              .update(projects)
              .set({ removedAt: sql`now()` })
              .where(
                and(
                  eq(projects.deviceId, device.deviceId),
                  eq(projects.kind, "folder"),
                  isNull(projects.removedAt),
                  isNull(projects.folderPreparationId),
                  ...(keep.length > 0 ? [notInArray(projects.localId, keep)] : []),
                ),
              )
              .returning({ projectId: projects.id });
            // ADR-0127: a folder its owner took off this computer is no longer shared, also if it comes back.
            let unshared = false;
            for (const { projectId } of removed)
              if (await endFolderSharing(tx, core, { projectId, deviceId: device.deviceId }, "removed"))
                unshared = true;
            if (unshared)
              tenantOf(tx).afterCommit(() => hub.sessionHandler?.onAccessChanged(device, "access_changed"));
            await core.realtime.appendEvent(tx, `org:${device.organizationId}`, EventTypes.projectUpdated, {
              deviceId: device.deviceId,
              count: out.length,
            });
            if (!hub.isCurrentSocket(device.deviceId, socket)) throw new Error("Device link replaced");
            return { projects: out, forget: [...gone] };
          },
        );
        await hub.withCurrentSocket(device, socket, () =>
          send({
            type: "projects.ack",
            projects: acked.projects,
            ...(acked.forget.length > 0 ? { forget: acked.forget } : {}),
          }),
        );
      };

      socket.on("message", (data, isBinary) => {
        if (socket.readyState !== socket.OPEN) return;
        lastFrameAt = Date.now();
        if (lastFrameAt >= device.expiresAt) return socket.close(4401, "credential expired");
        if (!proven) {
          // Consume exactly one bounded frame before any await or application dispatch.
          if (!pending()) return socket.close(4401, "handshake expired");
          if (isBinary || asBuffer(data).length > DEVICE_SOCKET_PROOF_MAX_BYTES)
            return socket.close(4426, "proof required");
          try {
            const frame = SocketProofFrame.safeParse(JSON.parse(data.toString()));
            if (
              !challenge ||
              !key ||
              !frame.success ||
              frame.data.challengeId !== challenge.challenge.challengeId ||
              !verifySocketProof(challenge.challenge, key.publicKey, frame.data.proof, token)
            )
              return socket.close(4403, "invalid proof");
            proven = true;
          } catch {
            socket.close(4426, "invalid proof");
          }
          return;
        }
        // 07.13 (D-15, PD-12, research Pattern 6): a binary frame is a live browser frame. It never enters the JSON
        // chain (a stream of JPEGs must never delay an ack) and is never parsed as JSON; ws `maxPayload` caps its
        // size. Drop it until this connection is ready. Log only the error name, never the bytes.
        if (isBinary) {
          // A superseded socket can still have queued binary frames during its replacement close.
          if (helloDone && !hub.isCurrentSocket(device.deviceId, socket)) return;
          if (!hub.isReadySocket(device.deviceId, socket))
            return socket.close(4426, "unexpected binary frame");
          const bytes = asBuffer(data);
          if (bytes[0] === WORK_TERMINAL_FRAME_KIND) {
            if (terminalFrames.length >= MAX_PENDING_TERMINAL_FRAMES) terminalFrames.length = 0;
            terminalFrames.push(bytes);
            void flushTerminal();
            return;
          }
          if (browserFrames.length === MAX_PENDING_BROWSER_FRAMES) browserFrames.shift();
          browserFrames.push(bytes);
          void flushBrowser();
          return;
        }
        const raw = data.toString();
        let decoded: unknown;
        let deliveryId: string | undefined;
        try {
          decoded = JSON.parse(raw);
          deliveryId = eventDeliveryId(decoded);
          hub.readPromptIds(device, socket, decoded);
        } catch {
          /* Preserve ordered invalid-frame handling. */
        }
        // A waiting turn may own the ordered handler. Only the live, bounded correlation
        // can enter this side path. It never acknowledges a command or advances a cursor.
        if (helloDone && (decoded as { type?: unknown } | null)?.type === "session.files.result") {
          if (Buffer.byteLength(raw) > SESSION_FILE_LOOKUP_LIMITS.maxBytes) return;
          const parsed = SessionFilesResultFrame.safeParse(decoded);
          if (parsed.success) hub.onSessionFilesResult(device, socket, parsed.data);
          return;
        }
        // 07.13.1.1 (IN-03): when the frame arrived, before it waits behind the frames ahead of it.
        const receivedAt = lastFrameAt;
        chain = chain
          .then(() => handle(decoded, receivedAt, deliveryId))
          .catch((err) => {
            if (err instanceof DeviceAuthorityLost) return socket.close(err.code, "device authority lost");
            if (!helloDone) {
              socket.close(pending() ? 1011 : 4401, "handshake failed");
              return;
            }
            // A superseded inventory rolls back on the next row lock. Never close the replacement.
            if (helloDone && !hub.isCurrentSocket(device.deviceId, socket)) return;
            if (helloDone && !hub.isReadySocket(device.deviceId, socket))
              socket.close(1011, "handshake failed");
            log.error({ err }, "device frame handling failed");
          });
      });
      socket.on("close", () => {
        browserFrames.length = 0;
        clearTimeout(expiryTimer);
        clearTimeout(helloTimer);
        clearTimeout(resumeTimer);
        clearInterval(idleTimer);
        if (helloDone) hub.detach(device, socket);
      });
      socket.on("error", (err) => log.warn({ error: errorName(err) }, "device socket error"));
      if (!pending()) return socket.close(4401, "credential expired");
      if (challenge) socket.send(JSON.stringify(challenge));
    },
  );
}
