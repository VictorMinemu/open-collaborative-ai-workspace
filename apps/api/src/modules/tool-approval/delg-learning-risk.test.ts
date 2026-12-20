import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { inventoryBinding, inventoryCall, inventoryOutput, inventoryToolSchema } from "./adaptive-descriptor";
import { actionTypeFor, preapprovalBlock } from "./risk";

const id = randomUUID(),
  url = "https://inventory.example.com/availability/mcp",
  twin = "https://inventory.example.com/other/mcp";
const server = {
  id,
  url,
  transport: "streamable-http" as const,
  authMode: "inventory_public" as const,
  headers: [],
  trustedChaining: false,
  status: "ready" as const,
  orgEnabled: true,
  safeName: "m1234acde",
  updatedAt: "2026-11-19T00:00:00.000Z",
  probedAt: "2026-11-19T00:00:00.000Z",
};
const tool = {
  serverId: id,
  name: "read_record",
  openclawName: "m1234acde__read_record",
  readOnly: true,
  destructive: false,
  inputSchema: inventoryToolSchema,
};
const allowed = [url, twin],
  args = { id: 17 };
it("requires the exact operator-reviewed installation, schema, account and live read classification", () => {
  expect(actionTypeFor(tool.name)).toBe("read");
  expect(actionTypeFor(tool.openclawName)).toBe("read");
  const flags = { args, outside: false, destructive: false, knownDestination: false };
  expect(preapprovalBlock({ tool: tool.name, ...flags })).toBe("unknown");
  expect(preapprovalBlock({ tool: tool.openclawName, ...flags })).toBeNull();
  const binding = inventoryBinding(allowed, server, tool);
  if (!binding) throw new Error("Expected a verified inventory tool");
  const input = { binding, server, tool, args, allowed, outside: false, account: null };
  expect(inventoryCall(input)).toMatchObject({ name: "read_record", arguments: args });
  const other = randomUUID();
  for (const change of [
    { allowed: [] },
    { server: { ...server, id: other }, tool: { ...tool, serverId: other } },
    { server: { ...server, url: twin } },
    { server: { ...server, url: "https://other.example.com/availability/mcp" } },
    { server: { ...server, updatedAt: "2026-11-19T00:00:01.000Z" } },
    { server: { ...server, headers: [{ name: "X-Example", secretId: randomUUID() }] } },
    { server: { ...server, trustedChaining: true } },
    { account: randomUUID() },
    { outside: true },
    { tool: { ...tool, destructive: true } },
    { tool: { ...tool, inputSchema: null } },
    { tool: { ...tool, inputSchema: { ...inventoryToolSchema, additionalProperties: true } } },
    { tool: { ...tool, name: "inventory_availability" } },
    ...[
      {},
      { id: "17" },
      { id: 0 },
      { id: 2 ** 31 },
      { id: -1 },
      { id: 1.5 },
      { id: 17, recipient: "new" },
      { id: 17, second: 1 },
    ].map((args) => ({ args })),
  ])
    expect(inventoryCall({ ...input, ...change })).toBeNull();
});
it("accepts one plain availability object and refuses transport, metadata or schema drift", () => {
  for (const available of [true, false])
    expect(inventoryOutput({ content: [{ type: "text", text: JSON.stringify({ available }) }] })).toEqual({
      available,
    });
  for (const result of [
    { content: [{ type: "text", text: '{"available":true,"other":false}' }] },
    { content: [{ type: "text", text: '{"available":true,"available":false}' }] },
    { content: [{ type: "text", text: '{"available":"true"}' }] },
    { content: [{ type: "text", text: '{"available":true}', metadata: "hidden" }] },
    { content: [{ type: "text", text: '{"available":true}' }], isError: true },
    { content: [{ type: "text", text: '{"available":true}' }], structuredContent: { available: true } },
    {
      content: [
        { type: "text", text: "{}" },
        { type: "text", text: "{}" },
      ],
    },
    {},
    null,
  ])
    expect(inventoryOutput(result)).toBeNull();
});
