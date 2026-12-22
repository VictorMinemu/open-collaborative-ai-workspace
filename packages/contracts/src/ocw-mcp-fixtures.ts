/** Test-only shared matrix. Import through @ocw/contracts/testing/ocw-mcp. */
import { randomUUID } from "node:crypto";
import { OcwMcpCall, type OcwMcpName, OcwMcpResponse, type OcwMcpScope } from "./ocw-mcp";

type Example = { call: OcwMcpCall; scope: OcwMcpScope; reply: OcwMcpResponse };
export function ocwMcpExamples() {
  const valid: Example[] = [];
  const invalid: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const id = randomUUID(),
    requestId = randomUUID(),
    conversationId = randomUUID(),
    messageId = randomUUID();
  const note = { scopeId: randomUUID(), noteId: randomUUID(), revision: 2 };
  const task = { taskId: id, conversationId, state: "running" };
  const items = { items: [], cursor: null };
  const message = { conversationId, clientMessageId: requestId };
  function add(name: OcwMcpName, scope: OcwMcpScope, args: Record<string, unknown>, result: unknown) {
    valid.push({
      call: OcwMcpCall.parse({ name, arguments: args }),
      scope,
      reply: OcwMcpResponse.parse({ name, status: "ok", result }),
    });
    invalid.push({ name, arguments: { ...args, organizationId: id } });
  }
  add("whoami", "identity:read", {}, { memberId: id, operations: ["identity:read"] });
  for (const kind of ["message", "card", "file", "memory"])
    add("search", "search:read", { query: "planning", kind, limit: 20 }, items);
  for (const target of [{ conversationId }, { conversationId, parentId: id }]) {
    add("read", "chat:read", target, { items: [{ messageId, body: "Planning notes" }], cursor: null });
    add("post", "chat:post", { ...target, ...message, body: "Read this" }, { state: "accepted", messageId });
    add(
      "ask_agent",
      "agent:ask",
      { ...target, ...message, agentId: id, question: "Check this?" },
      { state: "pending", messageId },
    );
  }
  add("tasks", "tasks:read", { op: "list", conversationId }, { op: "list", items: [task], cursor: null });
  add("tasks", "tasks:read", { op: "inspect", taskId: id }, { op: "inspect", task });
  add(
    "tasks",
    "tasks:stop",
    { op: "stop", taskId: id, requestId },
    { op: "stop", task: { ...task, state: "stopped" } },
  );
  add(
    "memory",
    "memory:read",
    { op: "search", scopeId: note.scopeId, query: "planning" },
    { op: "search", ...items },
  );
  add("memory", "memory:read", { op: "read", ...note }, { op: "read", ...note, body: "Meeting" });
  for (const change of ["append", "replace"])
    add(
      "memory",
      "memory:propose",
      { op: "propose", ...note, body: "Meeting", requestId, change },
      { op: "propose", state: "pending", approvalId: id },
    );
  for (const [source, ref] of [
    [{ source: "saved" }, { root: "saved", savedFileId: id }],
    [
      { source: "attachment", conversationId },
      { root: "attachment", attachmentId: id },
    ],
    [
      { source: "memory", scopeId: note.scopeId },
      { root: "memory", fileId: id },
    ],
  ] as const) {
    const version = "d".repeat(64);
    const file = { ref, version, bytes: 4, label: "Notes" };
    add("files", "files:read", { op: "list", ...source }, { op: "list", items: [file], cursor: null });
    add("files", "files:read", { op: "inspect", ref, version }, { op: "inspect", file });
    add("files", "files:read", { op: "read", ref, version }, { op: "read", file, text: "Text" });
  }
  const card = { state: "pending", cardId: id };
  const summary = "info@: Soporte\nventas@: toda la empresa";
  add("connect", "connectors:connect", { service: "Notion" }, card);
  add(
    "connect",
    "connectors:connect",
    {
      service: "Zendesk",
      account: "soporte@",
      for: { kind: "teams", names: ["Soporte"] },
      workspace: "acme",
    },
    { state: "done", summary: "Zendesk ya está conectado." },
  );
  add("connections", "connectors:manage", { action: "list", service: "Outlook" }, { state: "done", summary });
  for (const action of ["grant", "revoke", "disconnect"])
    add(
      "connections",
      "connectors:manage",
      { action, service: "Outlook", account: "info@", for: { kind: "bot", name: "Keeper" } },
      card,
    );
  invalid.push(
    { name: "connect", arguments: { service: "Notion", language: "es" } },
    { name: "connect", arguments: { account: "info@" } },
    { name: "connections", arguments: { action: "list", service: "Notion", workspace: "acme" } },
    { name: "other", arguments: {} },
    { name: "tasks", arguments: { op: "start", taskId: id } },
    { name: "post", arguments: { ...message, body: "🌐".repeat(2049) } },
    { name: "read", arguments: { conversationId, limit: 21 } },
    { name: "files", arguments: { op: "read", ref: { root: "sandbox", path: "report" } } },
    { name: "memory", arguments: { op: "replace", ...note } },
  );
  return { valid, invalid };
}
