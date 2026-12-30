import { describe, expect, it } from "vitest";
import { editConnectedTools } from "./connected-tools";

describe("private tools in the tool editor", () => {
  const bot = { capabilities: {} };
  const read = { sourceKind: "mcp", sourceId: "one", tool: "read" } as const;
  const list = { ...read, tool: "list" };
  const write = { ...read, tool: "write" };

  it("does not promote retained tools when a sibling is turned off", () => {
    expect(editConnectedTools(bot, [], [read, list], [read])).toEqual({
      grants: [],
      added: [],
      removed: ["list"],
      overrides: { connectorReadSelections: { one: ["read"] } },
    });
  });
  it("adding one explicit grant keeps reads private and unrelated edits leave defaults alone", () => {
    expect(editConnectedTools(bot, [], [read], [read, write])).toEqual({
      grants: [write],
      added: [],
      removed: [],
      overrides: { connectorReadSelections: { one: ["read"] } },
    });
    expect(editConnectedTools(bot, [], [read], [read, { ...write, sourceId: "two" }]).overrides).toBeNull();
  });
  it("turning on a company tool that was off stores a grant, and the defaults left on stay defaults", () => {
    const company = new Set(["one"]);
    expect(editConnectedTools(bot, [], [read], [read, write], [read, write], company)).toEqual({
      grants: [write],
      added: [],
      removed: [],
      overrides: { connectorReadSelections: { one: ["read"] } },
    });
    expect(editConnectedTools(bot, [], [read, write], [read], [read, write], company)).toEqual({
      grants: [],
      added: [],
      removed: ["write"],
      overrides: { connectorReadSelections: { one: ["read"] } },
    });
  });
  it("removing the last explicit grant keeps the source off", () => {
    expect(editConnectedTools(bot, [write], [], []).overrides).toEqual({
      connectorReadSelections: { one: [] },
    });
  });
});
