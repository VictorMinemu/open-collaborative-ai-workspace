import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { fitsMcpBytes } from "./ocw-mcp";
import { WorkConnectorCallState } from "./session-events";

/**
 * Phase 07.42 (ADR-0115 §3, D-01 to D-03): the wire contract of the Work Zone connector bridge, the `ocw_connectors`
 * server a device runs for Claude Code and Codex.
 *
 * No URL, host, token, server id, account id, label or audience ever has a field here. The API mints every tool name,
 * keeps `name → server, tool, account` on its side of the lease and decides each call again. Every object is strict, so
 * a row forwarded whole is refused instead of sent. Descriptions, input schemas, arguments and content are free text:
 * the API cleans them before it sends them, a schema here cannot. Account labels appear only in such text: as the values
 * of a tool's `ocw_account` argument (ADR-0117 §2) and in a refusal's sentence.
 *
 * The peers may be of different ages: the capability and the grant are read through their tolerant `…Field` schemas,
 * where a version this side does not know counts as absent. Changing a frame, a key or an enum needs a new capability
 * version.
 */

/** The MCP server name the runtimes see: `mcp__ocw_connectors__<tool>`. */
export const CONNECTOR_BRIDGE_SERVER = "ocw_connectors";

export const CONNECTOR_BRIDGE_LIMITS = {
  /** Tools in one grant. */
  tools: 256,
  /** Serialized bytes of one grant. */
  grantBytes: 512 * 1024,
  /** Keeps `mcp__ocw_connectors__<name>` within the runtimes' 64 characters. */
  nameChars: 40,
  titleChars: 120,
  descriptionChars: 1024,
  /** Serialized bytes of one tool's input schema. */
  schemaBytes: 16 * 1024,
  /** Serialized bytes of one call's arguments. */
  argumentsBytes: 32 * 1024,
  /** Bytes of one answer's text, before JSON escaping, as the connector call core cuts it. */
  contentBytes: 32 * 1024,
  messageChars: 300,
  /** Calls of one session waiting for an answer. */
  inflight: 4,
  /**
   * Calls that may wait for a person's approval at once; one more is refused with `cap_reached` before anybody is asked.
   * A prompt keeps one of its `inflight` calls for a tool that asks nobody. A device keeps most of the 24 connections of
   * its control socket: a Codex call holds one of them until it is answered.
   */
  waitingPerPrompt: 3,
  waitingPerDevice: 8,
  callsPerPrompt: 100,
  /** Request ids one lease remembers. */
  leaseCalls: 1024,
  /** Account names a tool's `ocw_account` argument may list; past that it takes any name and says how many there are. */
  labels: 50,
  approvalWaitMs: 600_000,
  executeMs: 30_000,
  /** At least the approval wait plus the execution. */
  serverDeadlineMs: 645_000,
  /** At least the server's deadline, so the device never gives up on a call the server may still run. */
  deviceTimeoutMs: 660_000,
} as const;

/** A name the API mints, never one a device or a service chose. Unique within one grant. */
export const BridgeToolName = z
  .string()
  .max(CONNECTOR_BRIDGE_LIMITS.nameChars)
  .regex(/^[A-Za-z0-9_-]{1,40}$/);
export type BridgeToolName = z.infer<typeof BridgeToolName>;

/**
 * What a daemon announces in `hello` and `capabilities`. `runtimes` = those the bridge can serve now. An empty list
 * still says that this daemon reads the bridge frames and the `ocw` scopes that came with them (R-05).
 */
export const ConnectorBridgeCapability = z.strictObject({
  version: z.literal(1),
  runtimes: z
    .array(z.enum(["claude-code", "codex"]))
    .max(2)
    .refine((items) => new Set(items).size === items.length),
});
export type ConnectorBridgeCapability = z.infer<typeof ConnectorBridgeCapability>;
/** Unknown or malformed = absent: a later revision withholds the bridge, never the device's link. */
export const ConnectorBridgeCapabilityField = ConnectorBridgeCapability.optional().catch(undefined);

const JsonObject = z.record(z.string(), z.unknown());

export const BridgeTool = z.strictObject({
  name: BridgeToolName,
  /** What the timeline shows, e.g. `Linear · create_issue`. */
  title: z.string().max(CONNECTOR_BRIDGE_LIMITS.titleChars),
  description: z.string().max(CONNECTOR_BRIDGE_LIMITS.descriptionChars),
  inputSchema: JsonObject.refine((schema) => schema.type === "object", {
    message: "the top-level type must be object",
  }).refine((schema) => fitsMcpBytes(schema, CONNECTOR_BRIDGE_LIMITS.schemaBytes), {
    message: "input schema over 16 KiB",
  }),
  /** A hint for the runtime only. The API decides every call with its own classification. */
  readOnly: z.boolean(),
});
export type BridgeTool = z.infer<typeof BridgeTool>;

/**
 * The connector tools of one prompt's author (D-02), added by the API to the sent copy of `session.start` / `prompt`
 * only and never stored with the command. `generation` is new per prompt; `digest` identifies the tool set, so a device
 * restarts nothing when it did not change.
 */
export const ConnectorBridgeGrant = z
  .strictObject({
    version: z.literal(1),
    generation: Id,
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    tools: z.array(BridgeTool).max(CONNECTOR_BRIDGE_LIMITS.tools),
  })
  .refine(({ tools }) => new Set(tools.map((tool) => tool.name)).size === tools.length, {
    message: "repeated tool name",
  })
  .refine((grant) => fitsMcpBytes(grant, CONNECTOR_BRIDGE_LIMITS.grantBytes), {
    message: "grant over 512 KiB",
  });
export type ConnectorBridgeGrant = z.infer<typeof ConnectorBridgeGrant>;
/** Unknown or malformed = absent: the prompt still runs, without connector tools. */
export const ConnectorBridgeGrantField = ConnectorBridgeGrant.optional().catch(undefined);

/** Why the API did not run a call the model may explain or repair. */
export const ConnectorBridgeRefusal = z.enum([
  "not_connected",
  "needs_reconnect",
  "account_choice_required",
  "account_not_found",
  "approval_denied",
  "approval_expired",
  "plan_mode",
  "cap_reached",
  "insufficient_scope",
  "blocked",
  "error",
]);
export type ConnectorBridgeRefusal = z.infer<typeof ConnectorBridgeRefusal>;

const encoder = new TextEncoder();

/**
 * `ok` is what the service answered (`isError` = its own error), untrusted text. `unknown` = the call may have run.
 * The bare states carry no reason.
 */
export const ConnectorCallResponse = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    content: z
      .string()
      .max(CONNECTOR_BRIDGE_LIMITS.contentBytes)
      .refine((text) => encoder.encode(text).byteLength <= CONNECTOR_BRIDGE_LIMITS.contentBytes, {
        message: "content over 32 KiB",
      }),
    truncated: z.boolean(),
    isError: z.boolean(),
  }),
  z.strictObject({
    status: z.literal("refused"),
    code: ConnectorBridgeRefusal,
    message: z.string().max(CONNECTOR_BRIDGE_LIMITS.messageChars),
  }),
  z.strictObject({ status: z.enum(["invalid", "denied", "unavailable", "unknown"]) }),
]);
export type ConnectorCallResponse = z.infer<typeof ConnectorCallResponse>;

const ConnectorLease = z.strictObject({ sessionId: Id, promptId: Id, generation: Id });

/** Device → API. Sent only under a live grant. The name and the arguments are untrusted model output. */
export const ConnectorCallFrame = ConnectorLease.extend({
  type: z.literal("connector.call"),
  requestId: Id,
  name: BridgeToolName,
  arguments: JsonObject.refine((args) => fitsMcpBytes(args, CONNECTOR_BRIDGE_LIMITS.argumentsBytes), {
    message: "arguments over 32 KiB",
  }),
});
export type ConnectorCallFrame = z.infer<typeof ConnectorCallFrame>;

/** API → device: the answer to one `requestId`. */
export const ConnectorResultFrame = ConnectorLease.extend({
  type: z.literal("connector.result"),
  requestId: Id,
  response: ConnectorCallResponse,
});
export type ConnectorResultFrame = z.infer<typeof ConnectorResultFrame>;

/** API → device: this generation's tools are gone (access, policy or an account changed). */
export const ConnectorRevokeFrame = z.strictObject({
  type: z.literal("connector.revoke"),
  sessionId: Id,
  generation: Id,
});
export type ConnectorRevokeFrame = z.infer<typeof ConnectorRevokeFrame>;

/** Why a call was refused or failed: what the device was told, or the reason behind an answer that carries none. */
export const WorkConnectorCallCode = z.enum([
  ...ConnectorBridgeRefusal.options,
  "invalid",
  "denied",
  "approval_required",
  "unavailable",
  /** The service answered with its own error. */
  "service_error",
]);
export type WorkConnectorCallCode = z.infer<typeof WorkConnectorCallCode>;

/**
 * One call as a reader of the session sees it, from their own route only (ADR-0117 §3): never on `ws:`, and never with
 * arguments or what the service answered.
 */
export const WorkConnectorCallView = z.strictObject({
  callId: Id,
  promptId: Id,
  state: WorkConnectorCallState,
  /** These three are null together, for a name that was not in the prompt's grant. */
  service: z.string().max(CONNECTOR_BRIDGE_LIMITS.titleChars).nullable(),
  action: z.string().max(CONNECTOR_BRIDGE_LIMITS.titleChars).nullable(),
  /** False = it may change something. */
  readOnly: z.boolean().nullable(),
  /**
   * The account the call used or asks to use, as it was called then. Null when none was chosen, and for the author's own
   * account seen by anyone else: one nobody renamed carries the service's name for it, often an e-mail address. A shared
   * account keeps its label.
   */
  accountLabel: z.string().max(60).nullable(),
  /** The viewer wrote the prompt and the account is their own, not one shared with them. */
  ownAccount: z.boolean(),
  approvalId: Id.nullable(),
  refusalCode: WorkConnectorCallCode.nullable(),
  createdAt: IsoDateTime,
  finishedAt: IsoDateTime.nullable(),
});
export type WorkConnectorCallView = z.infer<typeof WorkConnectorCallView>;

/** The calls of one prompt, the oldest first. */
export const WorkConnectorCallsResponse = z.strictObject({ calls: z.array(WorkConnectorCallView) });
export type WorkConnectorCallsResponse = z.infer<typeof WorkConnectorCallsResponse>;
