import { z } from "zod";
import { BotTaskStatus } from "./bot-tasks";
import { Id, IsoDateTime } from "./common";
import {
  ConnectAccountLabel,
  ConnectAudienceWords,
  ConnectionsAction,
  ConnectService,
  ConnectWorkspace,
} from "./connect";
import { isSafeWorkspaceText } from "./keys-projections";
import { privateAction } from "./private-action";

/** The same closed service is exposed over the Device Link and approved external clients. */
export const OCW_MCP_SERVER = "ocw";
export const OCW_MCP_PROTOCOL = "2025-11-25";
export const OCW_MCP_LIMITS = {
  page: 20,
  query: 512,
  excerpt: 512,
  write: 8192,
  content: 16384,
  input: 32768,
  output: 65536,
  inflight: 4,
  deadlineMs: 15000,
} as const;
export const OcwMcpScope = z.enum([
  "identity:read",
  "search:read",
  "chat:read",
  "chat:post",
  "agent:ask",
  "tasks:read",
  "tasks:stop",
  "memory:read",
  "memory:propose",
  "files:read",
  "connectors:connect",
  "connectors:manage",
]);
export type OcwMcpScope = z.infer<typeof OcwMcpScope>;
/** ADR-0117 §6: only a session's own device receives these. No external client is offered or granted them. */
export const WORKSPACE_ONLY_MCP_SCOPES = ["connectors:connect", "connectors:manage"] as const;
/** What an approved external client may be offered, consent to and hold (ADR-0071). */
export const ExternalMcpScope = OcwMcpScope.exclude(WORKSPACE_ONLY_MCP_SCOPES);
export type ExternalMcpScope = z.infer<typeof ExternalMcpScope>;
export const OcwMcpName = z.enum([
  "whoami",
  "search",
  "read",
  "post",
  "ask_agent",
  "tasks",
  "memory",
  "files",
  "connect",
  "connections",
]);
export type OcwMcpName = z.infer<typeof OcwMcpName>;
const encoder = new TextEncoder();
export function fitsMcpBytes(value: unknown, max: number): boolean {
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" && text.length <= max && encoder.encode(text).byteLength <= max;
  } catch {
    return false;
  }
}
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim().length > 0 && encoder.encode(s).byteLength <= max && isSafeWorkspaceText(s));
const query = text(OCW_MCP_LIMITS.query),
  write = text(OCW_MCP_LIMITS.write),
  excerpt = text(OCW_MCP_LIMITS.excerpt),
  content = text(OCW_MCP_LIMITS.content);
const revision = z.int().positive();
const version = z.string().regex(/^[0-9a-f]{64}$/);
const cursor = z
  .string()
  .max(512)
  .regex(/^[A-Za-z0-9_-]{24,512}$/);
const page = { limit: z.int().min(1).max(OCW_MCP_LIMITS.page).optional(), cursor: cursor.optional() };
const items = <T extends z.ZodType>(schema: T) =>
  z.strictObject({ items: z.array(schema).max(OCW_MCP_LIMITS.page), cursor: cursor.nullable() });
const chat = { conversationId: Id, parentId: Id.optional() };
const message = { ...chat, clientMessageId: Id };
const note = { scopeId: Id, noteId: Id, revision };
const noteHit = z.strictObject({ ...note, excerpt });
const task = z.strictObject({ taskId: Id, conversationId: Id, state: BotTaskStatus });
const listTask = z.strictObject({ op: z.literal("list"), conversationId: Id, ...page });
const inspectTask = z.strictObject({ op: z.literal("inspect"), taskId: Id });
const stopTask = z.strictObject({ op: z.literal("stop"), taskId: Id, requestId: Id });
const searchNotes = z.strictObject({ op: z.literal("search"), scopeId: Id, query, ...page });
const readNote = z.strictObject({ op: z.literal("read"), ...note });
const proposeNote = z.strictObject({
  op: z.literal("propose"),
  ...note,
  requestId: Id,
  change: z.enum(["append", "replace"]),
  body: write,
});
export const OcwMcpFileRef = z.discriminatedUnion("root", [
  z.strictObject({ root: z.literal("memory"), fileId: Id }),
  z.strictObject({ root: z.literal("attachment"), attachmentId: Id }),
  z.strictObject({ root: z.literal("saved"), savedFileId: Id }),
]);
export type OcwMcpFileRef = z.infer<typeof OcwMcpFileRef>;
const file = z.strictObject({
  ref: OcwMcpFileRef,
  version,
  bytes: z.int().nonnegative(),
  label: excerpt.optional(),
});
export type OcwMcpFile = z.infer<typeof file>;
const files = z.union([
  z.strictObject({ op: z.literal("list"), source: z.literal("saved"), ...page }),
  z.strictObject({ op: z.literal("list"), source: z.literal("attachment"), conversationId: Id, ...page }),
  z.strictObject({ op: z.literal("list"), source: z.literal("memory"), scopeId: Id, ...page }),
  z.strictObject({ op: z.enum(["inspect", "read"]), ref: OcwMcpFileRef, version }),
]);
const searchHit = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("message"), conversationId: Id, messageId: Id, excerpt }),
  z.strictObject({ kind: z.literal("card"), conversationId: Id, messageId: Id, excerpt }),
  z.strictObject({ kind: z.literal("file"), file, excerpt }),
  z.strictObject({ kind: z.literal("memory"), ...note, excerpt }),
]);
export type OcwMcpSearchHit = z.infer<typeof searchHit>;
/** The words of `ocw_connect` and `ocw_connections`, without their `language`: the server works out the card's. */
const connectWords = {
  service: ConnectService.describe("The service's name, as the person said it."),
  account: ConnectAccountLabel.optional().describe(
    "An account name, such as info@, only when they named one.",
  ),
  for: ConnectAudienceWords.optional().describe(
    "Who it is for, only when the person said so. Leave it out for themselves.",
  ),
};
/** A card the person finishes in the session, or the answer in words (a list names up to 20 accounts, one a line). */
const connectAnswer = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("pending"), cardId: Id }),
  z.strictObject({
    state: z.literal("done"),
    summary: z.string().trim().min(1).max(4000).refine(isSafeWorkspaceText),
  }),
]);
export const OCW_MCP_TOOLS = {
  whoami: {
    description: "Identify the current workspace member and permitted operations.",
    scopes: ["identity:read"],
    input: z.strictObject({}),
    output: z.strictObject({
      memberId: Id,
      operations: z.array(OcwMcpScope).max(OcwMcpScope.options.length),
    }),
  },
  search: {
    description: "Search one permitted workspace collection for bounded plain text.",
    scopes: ["search:read"],
    input: z.strictObject({ query, kind: z.enum(["message", "card", "file", "memory"]), ...page }),
    output: items(searchHit),
  },
  read: {
    description: "Read a page of messages from a conversation or one thread.",
    scopes: ["chat:read"],
    input: z.strictObject({ ...chat, ...page }),
    output: items(z.strictObject({ messageId: Id, body: content })),
  },
  post: {
    description:
      "Send one plain message to a conversation. Reuse the client message ID only for an identical retry.",
    scopes: ["chat:post"],
    input: z.strictObject({ ...message, body: write }),
    output: z.strictObject({ state: z.literal("accepted"), messageId: Id }),
  },
  ask_agent: {
    description: "Ask one permitted agent a question in an existing conversation. The reply arrives there.",
    scopes: ["agent:ask"],
    input: z.strictObject({ ...message, agentId: Id, question: write }),
    output: z.strictObject({ state: z.enum(["accepted", "pending"]), messageId: Id }),
  },
  tasks: {
    description: "View tasks in a conversation or request a permitted task operation.",
    scopes: ["tasks:read", "tasks:stop"],
    input: z.discriminatedUnion("op", [listTask, inspectTask, stopTask]),
    output: z.discriminatedUnion("op", [
      items(task).extend({ op: z.literal("list") }),
      z.strictObject({ op: z.literal("inspect"), task }),
      z.strictObject({ op: z.literal("stop"), task }),
    ]),
  },
  memory: {
    description: "Look up a note by scope and revision or send a change for human review.",
    scopes: ["memory:read", "memory:propose"],
    input: z.discriminatedUnion("op", [searchNotes, readNote, proposeNote]),
    output: z.discriminatedUnion("op", [
      items(noteHit).extend({ op: z.literal("search") }),
      z.strictObject({ op: z.literal("read"), ...note, body: content }),
      z.strictObject({ op: z.literal("propose"), state: z.literal("pending"), approvalId: Id }),
    ]),
  },
  files: {
    description: "List authorized files, inspect a current reference or read a small text file.",
    scopes: ["files:read"],
    input: files,
    output: z.discriminatedUnion("op", [
      items(file).extend({ op: z.literal("list") }),
      z.strictObject({ op: z.literal("inspect"), file }),
      z.strictObject({ op: z.literal("read"), file, text: content }),
    ]),
  },
  connect: {
    description:
      "Connect an account of a service the person uses. The person finishes on a card in this session. Never ask for links, keys or passwords here.",
    scopes: ["connectors:connect"],
    input: z.strictObject({
      ...connectWords,
      workspace: ConnectWorkspace.optional().describe(
        "The company's own name in the service's address (acme in acme.example.com). Pass it only when the person gave it or this tool asked for it.",
      ),
    }),
    output: connectAnswer,
  },
  connections: {
    description:
      "Say who can use a connected service (list), or give, remove or disconnect access. The person confirms every change on a card in this session. Nothing changes until they do.",
    scopes: ["connectors:manage"],
    input: z.strictObject({ action: ConnectionsAction, ...connectWords }),
    output: connectAnswer,
  },
} as const satisfies Record<
  OcwMcpName,
  { description: string; scopes: readonly OcwMcpScope[]; input: z.ZodType; output: z.ZodType }
>;

const request = <N extends OcwMcpName>(name: N) =>
  z.strictObject({
    name: z.literal(name),
    arguments: OCW_MCP_TOOLS[name].input as (typeof OCW_MCP_TOOLS)[N]["input"],
  });
const success = <N extends OcwMcpName>(name: N) =>
  z.strictObject({
    name: z.literal(name),
    status: z.literal("ok"),
    result: OCW_MCP_TOOLS[name].output as (typeof OCW_MCP_TOOLS)[N]["output"],
  });
export const OcwMcpCall = z
  .discriminatedUnion("name", [
    request("whoami"),
    request("search"),
    request("read"),
    request("post"),
    request("ask_agent"),
    request("tasks"),
    request("memory"),
    request("files"),
    request("connect"),
    request("connections"),
  ])
  .refine((value) => fitsMcpBytes(value, OCW_MCP_LIMITS.input));
export type OcwMcpCall = z.infer<typeof OcwMcpCall>;
export type OcwMcpArgs<N extends OcwMcpName> = Extract<OcwMcpCall, { name: N }>["arguments"];
export type OcwMcpResult<N extends OcwMcpName> = z.infer<(typeof OCW_MCP_TOOLS)[N]["output"]>;
export const OcwMcpRefusal = z.strictObject({
  status: z.enum(["invalid", "denied", "unavailable", "conflict", "unknown"]),
});
export type OcwMcpRefusal = z.infer<typeof OcwMcpRefusal>;
const ok = z.discriminatedUnion("name", [
  success("whoami"),
  success("search"),
  success("read"),
  success("post"),
  success("ask_agent"),
  success("tasks"),
  success("memory"),
  success("files"),
  success("connect"),
  success("connections"),
]);
export const OcwMcpResponse = z
  .union([OcwMcpRefusal, ok])
  .refine((value) => fitsMcpBytes(value, OCW_MCP_LIMITS.output));
export type OcwMcpResponse = z.infer<typeof OcwMcpResponse>;
export function parseMcpResponse(name: OcwMcpName, value: unknown): OcwMcpResponse {
  if (!fitsMcpBytes(value, OCW_MCP_LIMITS.output)) return { status: "unavailable" };
  const result = OcwMcpResponse.safeParse(value);
  if (!result.success || (result.data.status === "ok" && result.data.name !== name))
    return { status: "unavailable" };
  return result.data;
}
export function mcpScope(call: OcwMcpCall): OcwMcpScope {
  if (call.name === "tasks") return call.arguments.op === "stop" ? "tasks:stop" : "tasks:read";
  if (call.name === "memory") return call.arguments.op === "propose" ? "memory:propose" : "memory:read";
  return OCW_MCP_TOOLS[call.name].scopes[0];
}
export function isMcpWrite(call: OcwMcpCall) {
  return (
    call.name === "post" ||
    call.name === "ask_agent" ||
    call.name === "connect" ||
    call.name === "connections" ||
    (call.name === "tasks" && call.arguments.op === "stop") ||
    (call.name === "memory" && call.arguments.op === "propose")
  );
}

/** Derive SDK parameters from the same contracts, restricting mixed families to advertised operations. */
export function mcpParameters(name: OcwMcpName, scopes: readonly OcwMcpScope[]) {
  if (!OCW_MCP_TOOLS[name].scopes.some((s) => scopes.includes(s))) return null;
  if (name === "tasks" && !scopes.includes("tasks:stop"))
    return z.discriminatedUnion("op", [listTask, inspectTask]);
  if (name === "tasks" && !scopes.includes("tasks:read")) return stopTask;
  if (name === "memory" && !scopes.includes("memory:propose"))
    return z.discriminatedUnion("op", [searchNotes, readNote]);
  if (name === "memory" && !scopes.includes("memory:read")) return proposeNote;
  return OCW_MCP_TOOLS[name].input;
}

/** Resource selections are stable identifiers, never free-form destinations. */
export const OcwMcpTarget = z.strictObject({
  kind: z.enum(["conversation", "agent", "scope", "saved", "attachment", "task"]),
  id: Id,
});
export type OcwMcpTarget = z.infer<typeof OcwMcpTarget>;
export function mcpReplySchema(name: OcwMcpName, scopes: readonly OcwMcpScope[]) {
  let result: z.ZodType = OCW_MCP_TOOLS[name].output;
  // A caller without the workspace-only scopes never reads that they exist, not even in this schema.
  if (name === "whoami" && !WORKSPACE_ONLY_MCP_SCOPES.some((s) => scopes.includes(s)))
    result = OCW_MCP_TOOLS.whoami.output.extend({
      operations: z.array(ExternalMcpScope).max(ExternalMcpScope.options.length),
    });
  if (name === "tasks") {
    const [list, inspect, stop] = OCW_MCP_TOOLS.tasks.output.options;
    if (!scopes.includes("tasks:stop")) result = z.discriminatedUnion("op", [list, inspect]);
    else if (!scopes.includes("tasks:read")) result = stop;
  }
  if (name === "memory") {
    const [search, read, propose] = OCW_MCP_TOOLS.memory.output.options;
    if (!scopes.includes("memory:propose")) result = z.discriminatedUnion("op", [search, read]);
    else if (!scopes.includes("memory:read")) result = propose;
  }
  return z.union([OcwMcpRefusal, z.strictObject({ status: z.literal("ok"), name: z.literal(name), result })]);
}

function objectSchema(schema: z.ZodType) {
  const json = z.toJSONSchema(schema, { io: "input" });
  return { ...json, type: "object" as const };
}
export function workspaceCatalog(scopes: readonly OcwMcpScope[] = OcwMcpScope.options) {
  return OcwMcpName.options.flatMap((name) => {
    const input = mcpParameters(name, scopes);
    if (!input) return [];
    return [
      {
        name,
        description: OCW_MCP_TOOLS[name].description,
        inputSchema: objectSchema(input),
        outputSchema: objectSchema(mcpReplySchema(name, scopes)),
      },
    ];
  });
}

/** The reviewed installation, the organization ceiling, and personal consent
 * are independent. A missing selection never means "all". */
export const McpClientId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/);
export const McpScopes = z
  .array(ExternalMcpScope)
  .max(ExternalMcpScope.options.length)
  .refine((a) => new Set(a).size === a.length);
export const McpTargets = z
  .array(OcwMcpTarget)
  .max(100)
  .refine((a) => new Set(a.map((r) => r.id)).size === a.length);
const McpClientPolicy = z.strictObject({
  id: McpClientId,
  name: z.string().min(1).max(80),
  enabled: z.boolean(),
  revision: z.int().nonnegative(),
  scopes: McpScopes,
  resources: McpTargets,
});
export const McpSettings = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("off") }),
  z.strictObject({
    status: z.literal("configured"),
    organizationId: Id,
    generation: z.int().positive(),
    issuer: z.url({ protocol: /^https$/ }),
    resource: z.url({ protocol: /^https$/ }),
    clients: z.array(McpClientPolicy).max(32),
  }),
]);
export type McpSettings = z.infer<typeof McpSettings>;
export const McpPolicyUpdate = z
  .strictObject({
    clientId: McpClientId,
    enabled: z.boolean(),
    generation: z.int().positive(),
    expectedRevision: z.int().nonnegative(),
    scopes: McpScopes,
    resources: McpTargets,
  })
  .refine((v) => (v.enabled ? v.scopes.length > 0 : v.scopes.length === 0 && v.resources.length === 0));
export type McpPolicyUpdate = z.infer<typeof McpPolicyUpdate>;
export function mcpPolicyAction(organizationId: string, change: McpPolicyUpdate) {
  return privateAction(
    "external.policy",
    organizationId,
    change.expectedRevision + 1,
    McpPolicyUpdate.parse(change),
  );
}

const McpStartFields = {
  clientId: McpClientId,
  generation: z.int().positive(),
  expectedRevision: z.int().positive(),
};
export const McpLinkStart = z.strictObject(McpStartFields);
export type McpLinkStart = z.infer<typeof McpLinkStart>;
export const McpBeginResponse = z.strictObject({ url: z.url({ protocol: /^https$/ }).max(4096) });
export const McpConsent = z.strictObject({
  ...McpStartFields,
  pendingId: Id,
  scopes: McpScopes.refine((s) => s.length > 0),
  resources: McpTargets,
  expiresAt: IsoDateTime,
});
export type McpConsent = z.infer<typeof McpConsent>;
export function mcpConsentAction(body: McpConsent) {
  return privateAction("external.consent", body.pendingId, body.expectedRevision, McpConsent.parse(body));
}
const McpPersonalGrant = z.strictObject({
  id: Id,
  clientId: McpClientId,
  scopes: McpScopes,
  resources: McpTargets,
  issuedAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
const PendingLink = z.strictObject({
  id: Id,
  clientId: McpClientId,
  generation: z.int().positive(),
  revision: z.int().positive(),
  status: z.enum(["awaiting", "verified", "failed"]),
  expiresAt: IsoDateTime,
});
export const McpAccess = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("off") }),
  z.strictObject({
    status: z.literal("configured"),
    issuer: z.url({ protocol: /^https$/ }),
    resource: z.url({ protocol: /^https$/ }),
    organizationId: Id,
    generation: z.int().positive(),
    clients: z.array(McpClientPolicy).max(32),
    grants: z.array(McpPersonalGrant).max(32),
    pending: PendingLink.nullable(),
  }),
]);
export type McpAccess = z.infer<typeof McpAccess>;
