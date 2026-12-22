import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  ExternalMcpScope,
  isMcpWrite,
  McpScopes,
  mcpScope,
  OCW_MCP_TOOLS,
  OcwMcpCall,
  OcwMcpResponse,
  OcwMcpScope,
  parseMcpResponse,
  WORKSPACE_ONLY_MCP_SCOPES,
  workspaceCatalog,
} from "./ocw-mcp";

const id = randomUUID(),
  requestId = randomUUID();
const post = { conversationId: id, clientMessageId: requestId, body: "Review complete" };
const reference = { root: "attachment", attachmentId: id };
const note = { scopeId: id, noteId: randomUUID(), revision: 1 };
const version = "d".repeat(64);
const calls = [
  ["whoami", {}, "identity:read"],
  ["search", { query: "launch", kind: "message", limit: 20 }, "search:read"],
  ["read", { conversationId: id, parentId: randomUUID() }, "chat:read"],
  ["post", post, "chat:post"],
  [
    "ask_agent",
    {
      conversationId: id,
      agentId: randomUUID(),
      clientMessageId: requestId,
      question: "Can you review this?",
    },
    "agent:ask",
  ],
  ["tasks", { op: "list", conversationId: id }, "tasks:read"],
  ["tasks", { op: "inspect", taskId: id }, "tasks:read"],
  ["tasks", { op: "stop", taskId: id, requestId }, "tasks:stop"],
  ["memory", { op: "search", scopeId: id, query: "launch" }, "memory:read"],
  ["memory", { op: "read", ...note }, "memory:read"],
  ["memory", { op: "propose", ...note, requestId, change: "append", body: "Record this." }, "memory:propose"],
  ["files", { op: "list", source: "attachment", conversationId: id }, "files:read"],
  ["files", { op: "list", source: "saved" }, "files:read"],
  ["files", { op: "list", source: "memory", scopeId: id }, "files:read"],
  ["files", { op: "inspect", ref: reference, version }, "files:read"],
  ["files", { op: "read", ref: reference, version }, "files:read"],
  ["connect", { service: "Notion" }, "connectors:connect"],
  ["connections", { action: "list", service: "Notion" }, "connectors:manage"],
] as const;
it("keeps a closed tool catalog with one current scope for every operation", () => {
  expect(Object.keys(OCW_MCP_TOOLS)).toEqual([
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
  for (const [name, args, scope] of calls) {
    const call = OcwMcpCall.parse(JSON.parse(JSON.stringify({ name, arguments: args })));
    expect(mcpScope(call)).toBe(scope);
    expect(OCW_MCP_TOOLS[name].input.safeParse(args).success).toBe(true);
    expect(OcwMcpCall.safeParse({ ...call, actorId: id }).success).toBe(false);
    expect(OcwMcpCall.safeParse({ name, arguments: { ...args, actorId: id } }).success).toBe(false);
  }
});
it("refuses unknown, active, unbounded or noncanonical arguments before selecting a handler", () => {
  for (const [name, args] of [
    ["other", {}],
    ["whoami", { memberId: id }],
    ["post", { ...post, body: "x".repeat(8193) }],
    ["post", { ...post, body: "🌐".repeat(2049) }],
    ["post", { ...post, body: "/tmp/report.txt" }],
    ["post", { ...post, body: "k_abcdefghij" }],
    ["post", { ...post, body: "<iframe src='about:blank'></iframe>" }],
    ["search", { query: "π".repeat(257), kind: "file" }],
    ["search", { query: "a", kind: "work_session" }],
    ["read", { conversationId: id, limit: 21 }],
    ["read", { conversationId: id, cursor: "http://invalid.test" }],
    ["files", { op: "read", version, ref: { ...reference, url: "https://example.test" } }],
    ["files", { op: "inspect", version, ref: { root: "sandbox", agentId: id, path: "x" } }],
    ["files", { op: "read", ref: reference }],
    ["tasks", { op: "start", taskId: id }],
    ["memory", { op: "replace", ...note }],
  ])
    expect(OcwMcpCall.safeParse({ name, arguments: args }).success).toBe(false);
});
it("projects strict bounded matching replies and fixed refusals only", () => {
  const result = { memberId: id, operations: ["identity:read"] };
  const ok = { name: "whoami", status: "ok", result };
  expect(parseMcpResponse("whoami", ok)).toEqual(ok);
  expect(parseMcpResponse("read", ok)).toEqual({ status: "unavailable" });
  expect(
    OcwMcpResponse.safeParse({ ...ok, result: { ...result, email: "sample@example.test" } }).success,
  ).toBe(false);
  expect(OcwMcpResponse.safeParse({ status: "denied", error: "private" }).success).toBe(false);
  for (const status of ["denied", "invalid", "unavailable", "unknown", "conflict"])
    expect(parseMcpResponse("read", { status })).toEqual({ status });
  const file = { ref: reference, version, bytes: 1 };
  for (const text of ["k_abcd234567", "/var/run/private", "<script>bad()</script>", "x".repeat(16385)])
    expect(
      parseMcpResponse("files", { name: "files", status: "ok", result: { op: "read", file, text } }),
    ).toEqual({ status: "unavailable" });
  const long = {
    name: "read",
    status: "ok",
    result: {
      items: Array.from({ length: 5 }, () => ({ messageId: randomUUID(), body: "a".repeat(16000) })),
      cursor: null,
    },
  };
  expect(parseMcpResponse("read", long)).toEqual({ status: "unavailable" });
});

/** The scopes an approved external client could hold before the workspace-only ones existed (ADR-0071, ADR-0117 §6). */
const externalScopes = [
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
];
const accepts = (name: string, args: Record<string, unknown>) =>
  OcwMcpCall.safeParse({ name, arguments: args }).success;

it("takes the words of the chat connect tool, never a language or an unknown key (ADR-0117 §6)", () => {
  const audiences = [
    { kind: "me" },
    { kind: "company" },
    { kind: "teams", names: ["Soporte"] },
    { kind: "people", names: ["Ana"] },
    { kind: "bot", name: "Keeper" },
  ];
  for (const audience of audiences) {
    expect(accepts("connect", { service: "Outlook", for: audience })).toBe(true);
    expect(accepts("connections", { action: "grant", service: "Outlook", for: audience })).toBe(true);
  }
  expect(accepts("connect", { service: "Zendesk", account: "soporte@", workspace: "acme-help" })).toBe(true);
  for (const action of ["list", "grant", "revoke", "disconnect"])
    expect(accepts("connections", { action, service: "Outlook", account: "info@" })).toBe(true);
  for (const args of [
    {},
    { service: "N" },
    { service: "Notion", language: "es" },
    { service: "Notion", url: "https://example.test" },
    { service: "Notion", workspace: "acme.example.test" },
    { service: "Notion", for: { kind: "teams", names: [] } },
    { service: "Notion", for: { kind: "me", id } },
  ])
    expect(accepts("connect", args)).toBe(false);
  for (const args of [
    { service: "Notion" },
    { action: "list" },
    { action: "delete", service: "Notion" },
    { action: "list", service: "Notion", language: "es" },
    { action: "list", service: "Notion", workspace: "acme" },
  ])
    expect(accepts("connections", args)).toBe(false);
});

it("treats both connect tools as writes and answers with a card or a bounded summary", () => {
  for (const call of [
    { name: "connect", arguments: { service: "Notion" } },
    ...["list", "grant", "revoke", "disconnect"].map((action) => ({
      name: "connections",
      arguments: { action, service: "Notion" },
    })),
  ])
    expect(isMcpWrite(OcwMcpCall.parse(call))).toBe(true);
  const list = Array.from({ length: 20 }, (_, i) => `cuenta-${i}@: Soporte, Ventas`).join("\n");
  for (const name of ["connect", "connections"] as const) {
    const ok = (result: unknown) => ({ name, status: "ok", result });
    for (const result of [
      { state: "pending", cardId: id },
      { state: "done", summary: list },
      { state: "done", summary: "ñ".repeat(4000) },
    ])
      expect(parseMcpResponse(name, ok(result))).toEqual(ok(result));
    for (const result of [
      { state: "pending" },
      { state: "pending", cardId: id, summary: "Listo" },
      { state: "done", cardId: id },
      { state: "done", summary: "" },
      { state: "done", summary: "x".repeat(4001) },
      { state: "done", summary: "password: synthetic" },
      { state: "done", summary: "Listo", url: "https://example.test" },
    ])
      expect(parseMcpResponse(name, ok(result))).toEqual({ status: "unavailable" });
  }
  expect(
    parseMcpResponse("connect", {
      name: "connections",
      status: "ok",
      result: { state: "done", summary: "x" },
    }),
  ).toEqual({ status: "unavailable" });
});

it("keeps connector scopes inside the workspace: external policies and consents stay at the same ten", () => {
  expect(WORKSPACE_ONLY_MCP_SCOPES).toEqual(["connectors:connect", "connectors:manage"]);
  expect(ExternalMcpScope.options).toEqual(externalScopes);
  expect(OcwMcpScope.options).toEqual([...externalScopes, ...WORKSPACE_ONLY_MCP_SCOPES]);
  expect(McpScopes.parse(externalScopes)).toEqual(externalScopes);
  expect(McpScopes.safeParse(["identity:read", "identity:read"]).success).toBe(false);
  for (const scope of WORKSPACE_ONLY_MCP_SCOPES) {
    expect(ExternalMcpScope.safeParse(scope).success).toBe(false);
    expect(McpScopes.safeParse([scope]).success).toBe(false);
    expect(McpScopes.safeParse(["identity:read", scope]).success).toBe(false);
  }
});

it("lists each connect tool only under its own scope and never names either to an external client", () => {
  const names = (scopes: OcwMcpScope[]) => workspaceCatalog(scopes).map((t) => t.name);
  expect(names(["connectors:connect"])).toEqual(["connect"]);
  expect(names(["connectors:manage"])).toEqual(["connections"]);
  expect(JSON.stringify(workspaceCatalog(["connectors:connect"]))).not.toMatch(/oauth|token|mcp/i);
  expect(JSON.stringify(workspaceCatalog(["connectors:manage"]))).not.toMatch(/oauth|token|mcp/i);
  const external = workspaceCatalog(ExternalMcpScope.options);
  expect(external.map((t) => t.name)).toEqual(Object.keys(OCW_MCP_TOOLS).slice(0, 8));
  expect(JSON.stringify(external)).not.toContain("connect");
  expect(JSON.stringify(workspaceCatalog())).toContain("connectors:manage");
});
