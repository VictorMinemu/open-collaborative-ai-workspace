import { describe, expect, it } from "vitest";
import { editConnectedReads } from "./connected-reads";

describe("private reads in the tool editor", () => {
  const bot = { capabilities: {} };
  const read = { sourceKind: "mcp", sourceId: "one", tool: "read" } as const;
  const list = { ...read, tool: "list" };
  const write = { ...read, tool: "write" };

  it("does not promote retained tools when a sibling is turned off", () => {
    expect(editConnectedReads(bot, [], [read, list], [read])).toEqual({
      grants: [],
      removed: ["list"],
      overrides: { connectorReadSelections: { one: ["read"] } },
    });
  });
  it("adding one explicit grant keeps reads private and unrelated edits leave defaults alone", () => {
    expect(editConnectedReads(bot, [], [read], [read, write])).toEqual({
      grants: [write],
      removed: [],
      overrides: { connectorReadSelections: { one: ["read"] } },
    });
    expect(editConnectedReads(bot, [], [read], [read, { ...write, sourceId: "two" }]).overrides).toBeNull();
  });
  it("removing the last explicit grant keeps the source off", () => {
    expect(editConnectedReads(bot, [write], [], []).overrides).toEqual({
      connectorReadSelections: { one: [] },
    });
  });
});
