import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { mcpScope, OCW_MCP_TOOLS, OcwMcpCall, OcwMcpResponse, parseMcpResponse } from "./ocw-mcp";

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
