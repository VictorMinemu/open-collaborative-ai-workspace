import { randomUUID } from "node:crypto";
import { BridgeToolName, CONNECTOR_BRIDGE_LIMITS } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type BridgeNameItem, cleanWords, mintBridgeNames } from "./names";

/** Phase 07.42-10 (ADR-0117 §5; R-05): the names and titles a grant gives third-party tools. */
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const item = (serverName: string, toolName: string, over: Partial<BridgeNameItem> = {}): BridgeNameItem => ({
  serverId: A,
  serverName,
  toolName,
  toolTitle: null,
  ...over,
});
const nameOf = (one: BridgeNameItem) => mintBridgeNames([one])[0]?.name;
const titleOf = (one: BridgeNameItem) => mintBridgeNames([one])[0]?.title;

describe("the minted name", () => {
  it.each([
    ["CRM", "whoami", "crm__whoami"],
    ["Acme CRM (EU)", "list.records", "acme_crm_eu__list_records"],
    ["Linear", "create-issue", "linear__create-issue"],
    ["  __Notion__ ", "__get   page__", "notion__get_page"],
    // Compatibility forms read as the letters they stand for; anything else is one underscore.
    ["ＣＲＭ", "ﬁnd", "crm__find"],
    ["Señal", "日本語", "se_al__tool"],
    ["", "", "service__tool"],
    ["✨", "***", "service__tool"],
    ["CRM", "constructor", "crm__constructor"],
    ["CRM", "see https://mcp.canary.test/a", "crm__see_link"],
  ])("of %j and %j is %s", (server, tool, expected) => {
    expect(nameOf(item(server, tool))).toBe(expected);
  });

  it("cuts a long one, keeps a part of the tool's own name and never merges two", () => {
    const server = "A very long service name that goes on for sixty characters..";
    const items = [
      "records_list_all_open",
      "records_list_all_closed",
      "x".repeat(200),
      `${"x".repeat(200)}y`,
    ].map((tool) => item(server, tool));
    const names = mintBridgeNames(items).map((n) => n.name);
    expect(new Set(names).size).toBe(items.length);
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,40}$/u);
    expect(names[0]).toMatch(/^a_very_long_serv__records_list_[a-z0-9_]*_[0-9a-f]{6}$/u);
    // The cut name is the tool's own, whatever else is in the grant.
    expect(items.map(nameOf)).toEqual(names);
  });

  it("gives every tool of a collision its own name, so none passes for another", () => {
    const items = [
      item("Acme CRM", "list"),
      item("Acme.CRM", "list", { serverId: B }),
      item("Acme CRM", "LIST"),
      item("Acme CRM", "other"),
    ];
    const names = mintBridgeNames(items).map((n) => n.name);
    expect(new Set(names).size).toBe(4);
    for (const name of names.slice(0, 3)) expect(name).toMatch(/^acme_crm__list_[0-9a-f]{6}$/u);
    expect(names[3]).toBe("acme_crm__other");
  });

  it("keeps clear of a tool whose own name looks like a suffixed one", () => {
    const pair = [item("CRM", "list"), item("CRM", "list", { serverId: B })];
    const first = mintBridgeNames(pair)[0]?.name ?? "";
    const squatter = item("CRM", first.slice("crm__".length), { serverId: B });
    const names = mintBridgeNames([...pair, squatter]).map((n) => n.name);
    expect(new Set(names).size).toBe(3);
    // It has that name to itself; the others move aside.
    expect(names[2]).toBe(first);
  });

  it("does not depend on the order of the list", () => {
    const items = Array.from({ length: 300 }, (_, i) =>
      item(
        ["CRM", "C.R.M", "crm"][i % 3] as string,
        ["list", "List", `tool ${"y".repeat(i)}`][i % 3] as string,
        {
          serverId: randomUUID(),
        },
      ),
    );
    const minted = mintBridgeNames(items);
    const reversed = mintBridgeNames([...items].reverse()).reverse();
    expect(reversed).toEqual(minted);
    expect(new Set(minted.map((n) => n.name)).size).toBe(300);
    for (const { name } of minted) expect(BridgeToolName.safeParse(name).success, name).toBe(true);
  });
});

describe("the display title", () => {
  it("is the service and the tool's title, or its name when there is none", () => {
    expect(titleOf(item("CRM", "list", { toolTitle: "List records" }))).toBe("CRM · List records");
    expect(titleOf(item("CRM", "list"))).toBe("CRM · list");
    expect(titleOf(item("CRM", "list", { toolTitle: " \u202e " }))).toBe("CRM · list");
    expect(titleOf(item("\u200b", "\u0000"))).toBe("Service · Tool");
  });

  it("holds no hidden character, no address and at most 120 characters", () => {
    expect(
      titleOf(item("C\u202eRM\n2", "list", { toolTitle: "Get\u0007  https:\u200b//mcp.canary.test/a\tnow" })),
    ).toBe("CRM 2 · Get (link) now");
    const long = titleOf(item("CRM", "list", { toolTitle: "😀".repeat(200) })) as string;
    expect(long.length).toBeLessThanOrEqual(CONNECTOR_BRIDGE_LIMITS.titleChars);
    expect(long.isWellFormed()).toBe(true);
  });
});

describe("cleaned words", () => {
  it("keep their lines, lose what cannot be seen, and end in a whole character", () => {
    expect(cleanWords("One\r\n\ttwo\u2066\u{e0041}\u009b three", 100)).toBe("One\n\ttwo three");
    // Taking a hidden character out must not put an address together.
    expect(cleanWords("See http\u200bs://mcp.canary.test/x", 100)).toBe("See (link)");
    expect(cleanWords("ab😀", 3)).toBe("ab");
    expect(cleanWords("ab😀", 4)).toBe("ab😀");
  });
});
