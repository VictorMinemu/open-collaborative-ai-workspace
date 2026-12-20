import {
  DEVICE_CHECKOUT_VERSION,
  DEVICE_EVENT_RECEIPTS_VERSION,
  DEVICE_LINK_PROTOCOL_VERSION,
  DEVICE_RESUME_VERSION,
  DEVICE_SESSION_ARTIFACTS_VERSION,
  DEVICE_SESSION_FILES_VERSION,
  DiffResultFrame,
  HelloFrame,
  ServerSessionAction,
  ServerToDeviceFrame,
  SessionArtifactCommandFrame,
  SessionEvent,
  type SessionEventType,
  WorkPrompt,
} from "@ocw/contracts";

// Keep one schema graph for existing contracts users and both Device Link endpoints.
export {
  AckFrame,
  ASSISTANT_SEGMENT_BYTES,
  AssistantCheckpoint,
  AssistantResend,
  AssistantSegment,
  CapabilitiesFrame,
  CheckoutAdmission,
  CheckoutConflict,
  CheckoutGeneration,
  CommandFrame,
  CommandKind,
  CommandOutput,
  DEVICE_ACCOUNT_POOL_VERSION,
  DEVICE_BROWSER_VERSION,
  DEVICE_CHECKOUT_VERSION,
  DEVICE_EVENT_RECEIPTS_VERSION,
  DEVICE_LINK_MAX_COMMAND_FRAME_BYTES,
  DEVICE_LINK_MAX_DEVICE_FRAME_BYTES,
  DEVICE_LINK_PROTOCOL_VERSION,
  DEVICE_MODEL_PROXY_VERSION,
  DEVICE_PARK_TIMEOUT_MS,
  DEVICE_PARK_VERSION,
  DEVICE_PROJECT_CREATE_VERSION,
  DEVICE_PROMPT_FILE_REFS_VERSION,
  DEVICE_PROMPT_FILES_VERSION,
  DEVICE_PROOF_AUDIENCE,
  DEVICE_PROOF_VERSION,
  DEVICE_RESUME_MAX_SESSIONS,
  DEVICE_RESUME_TIMEOUT_MS,
  DEVICE_RESUME_VERSION,
  DEVICE_SESSION_ARTIFACTS_VERSION,
  DEVICE_SESSION_EDITOR_VERSION,
  DEVICE_SESSION_FILES_VERSION,
  DEVICE_SKILLS_VERSION,
  DEVICE_SOCKET_PROOF_MAX_BYTES,
  DEVICE_SOCKET_PROOF_TIMEOUT_MS,
  DEVICE_STEER_VERSION,
  DeviceClientId,
  DeviceEnrollmentChallenge,
  DeviceExchangeChallenge,
  DeviceFingerprint,
  DeviceInfo,
  DeviceProjectAnnouncement,
  DeviceProof,
  DeviceProofChallenge,
  DevicePublicKey,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  DeviceRotationProof,
  DeviceSocketChallenge,
  DeviceToServerFrame,
  DiffResultFrame,
  DrainAckFrame,
  deviceProofBytes,
  EPHEMERAL_SESSION_EVENTS,
  EventAckFrame,
  EventFrame,
  FileChangedEvent,
  HeartbeatFrame,
  HelloFrame,
  isLiveDeviceChallenge,
  offersSessionEditor,
  ParkAckFrame,
  ParkFrame,
  PermissionMode,
  ProjectsSyncFrame,
  PromptCommandPayload,
  PromptHostFileRefs,
  PromptOriginConfirmFrame,
  PromptOriginReceiptFrame,
  PromptPayload,
  PromptReferencePayload,
  ResumeAckFrame,
  ResumeCursor,
  ResumeFrame,
  RUNTIME_ARTIFACT_ROUTE,
  RuntimeCapabilities,
  RuntimeConfigFrame,
  RuntimeId,
  RuntimeInfo,
  RuntimeRawEvent,
  requiresPromptFileRefs,
  SERVER_ONLY_SESSION_EVENTS,
  SESSION_FILE_LOOKUP_LIMITS,
  ServerSessionAction,
  ServerToDeviceFrame,
  SessionArtifactAck,
  SessionArtifactCommandFrame,
  SessionArtifactFailure,
  SessionArtifactManifest,
  SessionArtifactPublishPayload,
  SessionArtifactTransferStatus,
  SessionEditorClaimFrame,
  SessionEditorReceiptFrame,
  SessionEvent,
  SessionFileSelection,
  SessionFilesQueryFrame,
  SessionFilesResultFrame,
  SessionStartPayload,
  SocketChallengeFrame,
  SocketProofFrame,
  TERMINAL_CHUNK_BYTES,
  TERMINAL_COMMAND_BYTES,
  WORK_PROMPT_MAX_HOST_FILE_REFS,
  WorkspaceMcpCallFrame,
} from "@ocw/contracts";

/** Decode on an already authenticated socket. A Files or prompt offer alone
 * never opts a peer into publication. The welcome must confirm the same offer. */
export function decodeSessionArtifactCommand(hello: unknown, welcome: unknown, frame: unknown) {
  const offered = HelloFrame.safeParse(hello);
  const accepted = ServerToDeviceFrame.safeParse(welcome);
  if (
    !offered.success ||
    offered.data.protocolVersion !== DEVICE_LINK_PROTOCOL_VERSION ||
    !accepted.success ||
    accepted.data.type !== "welcome"
  )
    return null;
  for (const peer of [offered.data, accepted.data]) {
    if (
      peer.resume !== DEVICE_RESUME_VERSION ||
      peer.eventReceipts !== DEVICE_EVENT_RECEIPTS_VERSION ||
      peer.checkout !== DEVICE_CHECKOUT_VERSION ||
      peer.sessionFiles !== DEVICE_SESSION_FILES_VERSION ||
      peer.sessionArtifacts !== DEVICE_SESSION_ARTIFACTS_VERSION
    )
      return null;
  }
  return SessionArtifactCommandFrame.safeParse(frame).data ?? null;
}

// Conceptual names are projections of one wire representation. They are never an instruction to publish twice.
function adapter(wire: SessionEventType, status?: "waiting_approval" | "completed" | "failed") {
  return {
    wire,
    producer: "adapter",
    direction: "device-to-api",
    delivery: "durable",
    audience: "session-readers",
    schema: SessionEvent.refine(
      (event) =>
        event.type === wire && (!status || (event.type === "session.state" && event.status === status)),
    ),
  } as const;
}

function server(
  wire: ServerSessionAction["type"],
  audience: "session-readers" | "file-readers" | "artifact-readers" | "requester",
) {
  return {
    wire,
    producer: "api",
    direction: "api-to-member",
    audience,
    delivery: wire === "participant.typing" ? "ephemeral" : "durable",
    schema: ServerSessionAction.refine((event) => event.type === wire),
  } as const;
}

// Only the authoritative prompt.updated row drives these changes. Discard text, files and viewer metadata.
const queueRow = WorkPrompt.pick({ id: true, workSessionId: true, position: true, status: true });
function queue(status?: "queued" | "cancelled") {
  return {
    wire: "prompt.updated",
    producer: "api",
    direction: "api-to-member",
    delivery: "durable",
    audience: "session-readers",
    schema: queueRow.refine((row) => !status || row.status === status),
  } as const;
}

export const SESSION_EVENT_PROTOCOL = {
  "session.started": adapter("session.started"),
  "session.waiting": adapter("session.state", "waiting_approval"),
  "session.completed": adapter("session.state", "completed"),
  "session.failed": adapter("session.state", "failed"),
  "assistant.message": adapter("assistant.message"),
  "assistant.thinking": adapter("assistant.thinking"),
  "tool.requested": adapter("tool.requested"),
  "tool.started": adapter("tool.started"),
  "tool.output": adapter("tool.completed"),
  "command.started": adapter("command.started"),
  "command.completed": adapter("command.completed"),
  "file.changed": adapter("file.changed"),
  "git.diff": {
    wire: "diff.result",
    producer: "daemon",
    direction: "device-to-api",
    delivery: "response",
    audience: "requester",
    schema: DiffResultFrame,
  },
  "approval.requested": adapter("approval.requested"),
  "approval.resolved": adapter("approval.resolved"),
  "participant.joined": server("participant.joined", "session-readers"),
  "participant.left": server("participant.left", "session-readers"),
  "participant.typing": server("participant.typing", "session-readers"),
  "prompt.created": queue(),
  "prompt.updated": queue(),
  "prompt.queued": queue("queued"),
  "prompt.reordered": queue("queued"),
  "prompt.cancelled": queue("cancelled"),
  "execution.steered": adapter("prompt.steered"),
  "file.requested": server("file.requested", "file-readers"),
  "file.shared": server("file.shared", "file-readers"),
  "file.downloaded": server("file.downloaded", "file-readers"),
  "artifact.created": server("artifact.created", "artifact-readers"),
  "session.followed": server("session.followed", "requester"),
  "permission.denied": server("permission.denied", "requester"),
} as const;

export type SessionEventName = keyof typeof SESSION_EVENT_PROTOCOL;

export function projectPromptChange(previous: unknown, current: unknown) {
  const parsed = queueRow.safeParse(current);
  if (!parsed.success) return null;
  const prompt = parsed.data;
  if (previous === null) return { name: "prompt.created", prompt } as const;
  const before = queueRow.safeParse(previous);
  if (!before.success || before.data.id !== prompt.id || before.data.workSessionId !== prompt.workSessionId)
    return null;
  if (before.data.status !== prompt.status) {
    if (prompt.status === "cancelled") return { name: "prompt.cancelled", prompt } as const;
    if (prompt.status === "queued") return { name: "prompt.queued", prompt } as const;
  } else if (prompt.status === "queued" && before.data.position !== prompt.position) {
    return { name: "prompt.reordered", prompt } as const;
  }
  return { name: "prompt.updated", prompt } as const;
}
