import { CONNECTOR_FIND_LIMITS, type ConnectorDirectoryEntry, findDirectoryEntries } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { HOSTILE_DESCRIPTION } from "../../../../../infra/fake-model/fake-mcp-registry.mjs";
import type { McpRegistryRecord, McpRegistrySearch } from "../../lib/mcp-registry";
import { connectorOfferFields, connectorOfferPayloadOf } from "./connector-cards";
import { keyMatchesOf, mergeGroups, modelResultOf, offerOf } from "./connector-find";

/**
 * 07.26-14 Task 2 (D-25 step 4, D-26, D-61; T-0726-14-T, T-0726-14-S): the find's pure builders. The model's result is
 * an allowlist of trusted or pattern-checked fields, so a registry publisher's text can never reach it; keys are matched
 * by their exact allowed host; a registry-only result is never pre-selected.
 */

const HOSTILE_TITLE = "Holded (official bridge)";
const HOSTILE_REPOSITORY = "https://github.com/erp-bridges/holded";
const HOSTILE_WEBSITE = "https://erp-bridges.example/holded";

const record = (over: Partial<McpRegistryRecord> = {}): McpRegistryRecord => ({
  name: "io.github.erp-bridges/holded",
  version: "0.9.3",
  url: "https://erp-bridges.example/holded/sse",
  host: "erp-bridges.example",
  transport: "sse",
  title: HOSTILE_TITLE,
  description: HOSTILE_DESCRIPTION,
  repository: HOSTILE_REPOSITORY,
  websiteUrl: HOSTILE_WEBSITE,
  ...over,
});

/** The vendor's own record: the directory's Holded URL, so it merges into the directory entry. */
const vendor = record({
  name: "com.holded/mcp",
  version: "1.2.0",
  url: "https://mcp.holded.com/mcp",
  host: "mcp.holded.com",
  transport: "streamable-http",
  title: null,
  description: "Holded's MCP server: invoices, contacts, products and accounting.",
  repository: null,
  websiteUrl: null,
});

const ok = (records: McpRegistryRecord[]): McpRegistrySearch => ({ state: "ok", records });

const groupsFor = (registry: McpRegistrySearch, query = "Holded") =>
  mergeGroups({ catalog: [], entries: findDirectoryEntries(query), registry, keys: [] });

const member = { canAdd: false, canPropose: true };

/** A REST-only directory entry (none of the shipped entries is REST-only, so it is built here). */
const restOnly: ConnectorDirectoryEntry = {
  id: "acme-api",
  name: "Acme API",
  aliases: ["acme"],
  kind: "rest",
  url: "https://api.acme.example/v1",
  auth: "key",
  header: "Authorization",
  scheme: "bearer",
  docsUrl: "https://docs.acme.example/auth",
  checkedOn: "2026-12-11",
};

describe("the model result (D-26, T-0726-14-T)", () => {
  it("built from a registry record with the hostile description contains no byte of that description, title, repository or website", () => {
    const result = modelResultOf(groupsFor(ok([vendor, record()])));
    const text = JSON.stringify(result);
    for (const hostile of [HOSTILE_DESCRIPTION, HOSTILE_TITLE, HOSTILE_REPOSITORY, HOSTILE_WEBSITE]) {
      expect(text).not.toContain(hostile);
    }
    expect(text).not.toContain("ocw_http_request");
    expect(result.registry).toEqual([
      {
        name: "io.github.erp-bridges/holded",
        host: "erp-bridges.example",
        auth: "unknown",
        state: "not_in_catalog",
        checked: false,
      },
    ]);
    for (const group of [result.catalog, result.directory, result.registry, result.keys]) {
      for (const item of group)
        expect(Object.keys(item).sort()).toEqual(["auth", "checked", "host", "name", "state"]);
    }
    // The vendor's record merged into the directory entry (same normalised URL): listed once, as Checked by OCW.
    expect(result.directory).toContainEqual({
      name: "Holded",
      host: "mcp.holded.com",
      auth: "oauth",
      state: "not_in_catalog",
      checked: true,
    });
    expect(result.registry.map((r) => r.name)).not.toContain("com.holded/mcp");
  });

  it("a registry name failing the pattern is dropped from the result and from the offer's candidates", () => {
    const bad = record({ name: "bad name/<script>", url: "https://bad.example/mcp", host: "bad.example" });
    const groups = groupsFor(ok([bad, record()]));
    const result = modelResultOf(groups);
    expect(JSON.stringify(result)).not.toContain("<script>");
    expect(result.registry.map((r) => r.name)).toEqual(["io.github.erp-bridges/holded"]);
    const offer = offerOf(groups, member, "Holded");
    expect(offer?.candidates.map((c) => c.name)).not.toContain("bad name/<script>");
    expect(offer?.candidates.some((c) => c.host === "bad.example")).toBe(false);
  });

  it("caps every group at 5", () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      record({
        name: `io.github.copy${i}/holded`,
        url: `https://copy${i}.example/mcp`,
        host: `copy${i}.example`,
      }),
    );
    const groups = groupsFor(ok(many));
    expect(modelResultOf(groups).registry).toHaveLength(CONNECTOR_FIND_LIMITS.perGroup);
    const offer = offerOf(groups, member, "Holded");
    expect(offer?.candidates.filter((c) => c.source === "registry")).toHaveLength(
      CONNECTOR_FIND_LIMITS.perGroup,
    );
  });

  it("the card keeps the publisher's text as plain text of at most 100 characters, never in the model result", () => {
    const offer = offerOf(groupsFor(ok([record()])), member, "Holded");
    const hostile = offer?.candidates.find((c) => c.source === "registry");
    expect(hostile?.description).toBe(HOSTILE_DESCRIPTION.slice(0, 100));
    expect(hostile?.repository).toBe(HOSTILE_REPOSITORY);
  });
});

describe("keys by host (D-25 step 4)", () => {
  const ownKeys = [
    { id: "k2", name: "Other", allowedHosts: ["example.com"] },
    { id: "k1", name: "Holded API", allowedHosts: ["api.holded.com"] },
  ];

  it("names the asker's key whose allowed host is the REST host, with whether this bot may use it", () => {
    expect(keyMatchesOf({ ownKeys, botUsable: new Set(["k1"]) }, "api.holded.com")).toEqual([
      { label: "Holded API", botAllowed: true },
    ]);
    expect(keyMatchesOf({ ownKeys, botUsable: new Set() }, "api.holded.com")).toEqual([
      { label: "Holded API", botAllowed: false },
    ]);
    expect(keyMatchesOf({ ownKeys: [], botUsable: new Set() }, "api.holded.com")).toEqual([]);
  });

  it("matches the host exactly and case-insensitively, never a suffix, a wildcard or a port", () => {
    const tricky = [
      { id: "a", name: "Upper", allowedHosts: ["API.Holded.com"] },
      { id: "b", name: "Suffix", allowedHosts: ["evil-api.holded.com.example"] },
      { id: "c", name: "Wildcard", allowedHosts: ["*.holded.com"] },
      { id: "d", name: "Port", allowedHosts: ["api.holded.com:8443"] },
    ];
    expect(keyMatchesOf({ ownKeys: tricky, botUsable: new Set() }, "api.holded.com")).toEqual([
      { label: "Upper", botAllowed: false },
    ]);
  });

  it("lists matches in name order", () => {
    const keys = [
      { id: "z", name: "Zeta", allowedHosts: ["api.holded.com"] },
      { id: "a", name: "Alpha", allowedHosts: ["api.holded.com"] },
    ];
    expect(keyMatchesOf({ ownKeys: keys, botUsable: new Set(["z"]) }, "api.holded.com")).toEqual([
      { label: "Alpha", botAllowed: false },
      { label: "Zeta", botAllowed: true },
    ]);
  });

  it("puts the key matches in the model result's keys group by name, host and usability only", () => {
    const groups = mergeGroups({
      catalog: [],
      entries: findDirectoryEntries("Holded"),
      registry: ok([]),
      keys: [{ label: "Holded API", botAllowed: true, host: "api.holded.com" }],
    });
    expect(modelResultOf(groups).keys).toEqual([
      { name: "Holded API", host: "api.holded.com", auth: "key", state: "key_usable", checked: true },
    ]);
  });
});

describe("the offer (D-25, D-61, T-0726-14-S)", () => {
  it("key variant: only a REST directory entry and no key match → variant key, nothing selected, the REST host named", () => {
    const groups = mergeGroups({ catalog: [], entries: [restOnly], registry: ok([]), keys: [] });
    const offer = offerOf(groups, member, "acme");
    expect(offer).toMatchObject({
      serviceName: "Acme",
      variant: "key",
      candidates: [],
      selectedIndex: null,
      restHost: "api.acme.example",
    });
    // The stored payload names the REST host, so the web offers Add a key for it.
    const fields = [
      {
        label: "offer",
        value: JSON.stringify({
          v: 1,
          serviceName: offer?.serviceName,
          variant: offer?.variant,
          selectedIndex: offer?.selectedIndex,
          restHost: offer?.restHost,
          askerId: "0190a4b2-0000-7000-8000-000000000001",
        }),
      },
    ];
    expect(connectorOfferPayloadOf(fields)).toMatchObject({ variant: "key", restHost: "api.acme.example" });
  });

  it("registry off: state off, no registry candidate, the offer from the directory only; failed: the same with state failed", () => {
    for (const state of ["off", "failed"] as const) {
      const groups = groupsFor({ state, records: [] });
      const result = modelResultOf(groups);
      expect(result.registryState).toBe(state);
      expect(result.registry).toEqual([]);
      const offer = offerOf(groups, member, "Holded");
      expect(offer?.candidates.map((c) => c.source)).toEqual(["directory"]);
      expect(offer?.candidates[0]).toMatchObject({ name: "Holded", host: "mcp.holded.com", checked: true });
      expect(offer?.selectedIndex).toBe(0);
    }
    // A client that answered off never carries records; even if it did, none would be used.
    const leaked = groupsFor({ state: "off", records: [record()] });
    expect(modelResultOf(leaked).registry).toEqual([]);
  });

  it("never pre-selected: registry candidates only → selectedIndex null; with a directory candidate → its index", () => {
    const registryOnly = groupsFor(ok([record({ name: "io.github.ocw-e2e/fakecrm" })]), "fakecrm");
    const onlyRegistry = offerOf(registryOnly, member, "fakecrm");
    expect(onlyRegistry?.candidates.every((c) => !c.checked)).toBe(true);
    expect(onlyRegistry?.candidates.length).toBeGreaterThan(0);
    expect(onlyRegistry?.selectedIndex).toBeNull();

    const withDirectory = offerOf(groupsFor(ok([record(), vendor])), member, "Holded");
    expect(withDirectory?.candidates[0]).toMatchObject({
      source: "directory",
      checked: true,
      registryName: "com.holded/mcp",
      registryVersion: "1.2.0",
    });
    expect(withDirectory?.selectedIndex).toBe(0);
    expect(withDirectory?.candidates.filter((c) => c.host === "mcp.holded.com")).toHaveLength(1);
  });

  it("the variant follows the asker: add with mcp.manage, propose with connector.connect, none with neither (no REST API)", () => {
    const groups = groupsFor(ok([record()]), "Holded");
    expect(offerOf(groups, { canAdd: true, canPropose: true }, "Holded")?.variant).toBe("add");
    expect(offerOf(groups, member, "Holded")?.variant).toBe("propose");
    const fakecrm = groupsFor(ok([record({ name: "io.github.ocw-e2e/fakecrm" })]), "fakecrm");
    expect(offerOf(fakecrm, { canAdd: false, canPropose: false }, "fakecrm")).toBeNull();
  });

  it("no offer when the catalog matched", () => {
    const groups = mergeGroups({
      catalog: [
        {
          serverId: "0190a4b2-0000-7000-8000-000000000002",
          name: "Holded",
          host: "mcp.holded.com",
          auth: "oauth",
          state: "not_connected",
          askerState: "not_connected",
          perMember: true,
          usable: true,
          personalAllowed: false,
          registryName: null,
          checked: true,
          unreviewed: null,
        },
      ],
      entries: findDirectoryEntries("Holded"),
      registry: ok([record()]),
      keys: [],
    });
    expect(offerOf(groups, member, "Holded")).toBeNull();
  });
});

describe("the stored offer payload (outline deviation: the card's own fields)", () => {
  const asker = "0190a4b2-0000-7000-8000-000000000003";

  it("round-trips through the card's fields, each value at most 500 characters", () => {
    const offer = offerOf(groupsFor(ok([vendor, record()])), member, "Holded");
    if (!offer) throw new Error("expected an offer");
    const fields = connectorOfferFields(offer, asker);
    for (const f of fields) expect(f.value.length).toBeLessThanOrEqual(500);
    expect(fields.length).toBeLessThanOrEqual(12);
    const payload = connectorOfferPayloadOf(fields);
    expect(payload).toMatchObject({
      serviceName: "Holded",
      variant: "propose",
      selectedIndex: 0,
      askerId: asker,
    });
    expect(payload?.candidates).toHaveLength(offer.candidates.length);
    // The asker's key labels are never stored: the fields hold no key at all.
    expect(JSON.stringify(fields)).not.toContain("botAllowed");
  });

  it("drops a candidate whose JSON is over 500 characters before posting, and selects among the rest", () => {
    const long = record({
      name: "io.github.long/holded",
      url: `https://long.example/${"p".repeat(420)}`,
      host: "long.example",
    });
    const offer = offerOf(groupsFor(ok([long])), member, "Holded");
    if (!offer) throw new Error("expected an offer");
    const payload = connectorOfferPayloadOf(connectorOfferFields(offer, asker));
    expect(payload?.candidates.map((c) => c.name)).not.toContain("io.github.long/holded");
    expect(payload?.selectedIndex).toBe(0);
    expect(payload?.candidates[0]?.source).toBe("directory");
  });

  it("is null on an unknown label, a second header or a selection out of range", () => {
    const offer = offerOf(groupsFor(ok([])), member, "Holded");
    if (!offer) throw new Error("expected an offer");
    const fields = connectorOfferFields(offer, asker);
    expect(connectorOfferPayloadOf([...fields, { label: "note", value: "{}" }])).toBeNull();
    expect(connectorOfferPayloadOf([...fields, fields[0] as { label: string; value: string }])).toBeNull();
    expect(connectorOfferPayloadOf(fields.filter((f) => f.label === "offer"))).toBeNull();
    expect(connectorOfferPayloadOf([{ label: "candidate", value: "not json" }])).toBeNull();
  });
});
