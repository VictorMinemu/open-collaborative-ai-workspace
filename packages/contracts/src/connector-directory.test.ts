import { describe, expect, it } from "vitest";
import { CONNECTOR_DIRECTORY, ConnectorDirectoryEntry, findDirectoryEntries } from "./connector-directory";
import { CONNECTOR_FIND_LIMITS, ConnectorDirectoryId, normalizeConnectorUrl } from "./connectors";
import { isAllowedInjectionHeader, VaultInjectionScheme } from "./keychain";

const ids = (q: string) => findDirectoryEntries(q).map((e) => e.id);

describe("the curated OCW directory (07.26 D-25 step 3, D-59)", () => {
  it("at least 15 entries, unique ids and unique normalised URLs, every URL https", () => {
    expect(CONNECTOR_DIRECTORY.length).toBeGreaterThanOrEqual(15);
    expect(CONNECTOR_DIRECTORY.filter((e) => e.kind === "mcp")).toHaveLength(19);
    expect(CONNECTOR_DIRECTORY.filter((e) => e.kind === "rest")).toHaveLength(2);
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    for (const entry of CONNECTOR_DIRECTORY) {
      expect(ConnectorDirectoryEntry.safeParse(entry).success, entry.id).toBe(true);
      expect(ConnectorDirectoryId.safeParse(entry.id).success, entry.id).toBe(true);
      expect(new URL(entry.url).protocol, entry.id).toBe("https:");
      expect(new URL(entry.docsUrl).protocol, entry.id).toBe("https:");
      const key = normalizeConnectorUrl(entry.url);
      expect(key, entry.id).not.toBeNull();
      expect(seenIds.has(entry.id), entry.id).toBe(false);
      expect(seenUrls.has(key as string), entry.id).toBe(false);
      seenIds.add(entry.id);
      seenUrls.add(key as string);
    }
  });

  it("Holded MCP is https://mcp.holded.com/mcp and Holded REST is https://api.holded.com/api/v2 with Bearer", () => {
    const mcp = CONNECTOR_DIRECTORY.find((e) => e.id === "holded-mcp");
    expect(mcp).toMatchObject({
      kind: "mcp",
      name: "Holded",
      url: "https://mcp.holded.com/mcp",
      auth: "oauth",
      transport: "streamable-http",
    });
    const rest = CONNECTOR_DIRECTORY.find((e) => e.id === "holded-api");
    expect(rest).toMatchObject({
      kind: "rest",
      url: "https://api.holded.com/api/v2",
      auth: "key",
      header: "Authorization",
      scheme: "bearer",
      docsUrl: "https://www.holded.com/es/desarrolladores/autenticacion",
    });
    expect(CONNECTOR_DIRECTORY.find((e) => e.id === "github-mcp")?.url).toBe(
      "https://api.githubcopilot.com/mcp/",
    );
    expect(CONNECTOR_DIRECTORY.find((e) => e.id === "cloudflare-docs-mcp")?.auth).toBe("none");
    expect(CONNECTOR_DIRECTORY.find((e) => e.id === "paypal-mcp")).toMatchObject({
      url: "https://mcp.paypal.com/http",
      auth: "key",
    });
    for (const id of ["hubspot-mcp", "vercel-mcp", "box-mcp"]) {
      expect(CONNECTOR_DIRECTORY.find((e) => e.id === id)?.authNote, id).toBeTruthy();
    }
  });

  it("no entry for Canva, monday.com, Miro, Webflow or Hugging Face", () => {
    for (const entry of CONNECTOR_DIRECTORY) {
      const haystack = [entry.id, entry.name, ...entry.aliases, new URL(entry.url).hostname]
        .join(" ")
        .toLowerCase();
      for (const vendor of ["canva", "monday", "miro", "webflow", "hugging"]) {
        expect(haystack, `${entry.id} ${vendor}`).not.toContain(vendor);
      }
    }
    // Not verified in research either: no Stripe REST (assumed) and no Notion REST (needs a second header).
    expect(CONNECTOR_DIRECTORY.some((e) => e.kind === "rest" && e.aliases.includes("stripe"))).toBe(false);
    expect(CONNECTOR_DIRECTORY.some((e) => e.kind === "rest" && e.aliases.includes("notion"))).toBe(false);
  });

  it("every entry has aliases, auth kind, docs URL and a checkedOn date", () => {
    for (const entry of CONNECTOR_DIRECTORY) {
      expect(entry.aliases.length, entry.id).toBeGreaterThanOrEqual(1);
      expect(entry.aliases.length, entry.id).toBeLessThanOrEqual(8);
      for (const alias of entry.aliases) expect(alias, entry.id).toBe(alias.toLowerCase());
      expect(entry.checkedOn, entry.id).toBe("2026-12-11");
      expect(["oauth", "key", "none"], entry.id).toContain(entry.auth);
      if (entry.kind === "mcp") {
        expect(entry.transport, entry.id).toBeDefined();
        expect(entry.header, entry.id).toBeUndefined();
        expect(entry.scheme, entry.id).toBeUndefined();
      } else {
        expect(entry.transport, entry.id).toBeUndefined();
        expect(entry.auth, entry.id).toBe("key");
        expect(isAllowedInjectionHeader(entry.header as string), entry.id).toBe(true);
        expect(VaultInjectionScheme.safeParse(entry.scheme).success, entry.id).toBe(true);
      }
    }
  });

  it("the entry schema refuses a broken kind, an http URL or a free-form date", () => {
    const mcp = CONNECTOR_DIRECTORY.find((e) => e.id === "notion-mcp") as ConnectorDirectoryEntry;
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, transport: undefined }).success).toBe(false);
    expect(
      ConnectorDirectoryEntry.safeParse({ ...mcp, header: "Authorization", scheme: "bearer" }).success,
    ).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, url: "http://mcp.notion.com/mcp" }).success).toBe(
      false,
    );
    expect(
      ConnectorDirectoryEntry.safeParse({ ...mcp, docsUrl: "http://developers.notion.com" }).success,
    ).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, checkedOn: "11/12/2026" }).success).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, aliases: [] }).success).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, aliases: ["Notion"] }).success).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, extra: true }).success).toBe(false);
    const rest = CONNECTOR_DIRECTORY.find((e) => e.id === "github-api") as ConnectorDirectoryEntry;
    expect(ConnectorDirectoryEntry.safeParse({ ...rest, auth: "oauth" }).success).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...rest, scheme: undefined }).success).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...rest, transport: "sse" }).success).toBe(false);
  });

  it("findDirectoryEntries matches names and aliases, MCP entries first", () => {
    expect(ids("holded")).toEqual(["holded-mcp", "holded-api"]);
    expect(ids(" HOLDED ")).toEqual(["holded-mcp", "holded-api"]);
    expect(ids("Holded ERP")).toEqual(["holded-mcp", "holded-api"]);
    expect(ids("hol")).toEqual(["holded-mcp", "holded-api"]);
    expect(ids("github")).toEqual(["github-mcp", "github-api"]);
    expect(ids("cloudflare")).toEqual(["cloudflare-mcp", "cloudflare-docs-mcp"]);
    expect(ids("jira")).toEqual(["atlassian-mcp"]);
    expect(ids("Fígma")).toEqual(["figma-mcp"]);
    expect(ids("canva")).toEqual([]);
    expect(ids("")).toEqual([]);
    expect(ids("x")).toEqual([]);
  });

  it("returns at most perGroup entries per kind in a new array; the directory is frozen", () => {
    for (const q of ["mcp", "a", "co", "holded", "github", "cloudflare docs"]) {
      const found = findDirectoryEntries(q);
      expect(found.length, q).toBeLessThanOrEqual(CONNECTOR_FIND_LIMITS.perGroup * 2);
      expect(found.filter((e) => e.kind === "mcp").length, q).toBeLessThanOrEqual(
        CONNECTOR_FIND_LIMITS.perGroup,
      );
      expect(found.filter((e) => e.kind === "rest").length, q).toBeLessThanOrEqual(
        CONNECTOR_FIND_LIMITS.perGroup,
      );
    }
    const found = findDirectoryEntries("holded");
    const before = CONNECTOR_DIRECTORY.length;
    found.pop();
    found.push(found[0] as ConnectorDirectoryEntry);
    expect(CONNECTOR_DIRECTORY.length).toBe(before);
    expect(findDirectoryEntries("holded").map((e) => e.id)).toEqual(["holded-mcp", "holded-api"]);
    expect(Object.isFrozen(CONNECTOR_DIRECTORY)).toBe(true);
    expect(() =>
      (CONNECTOR_DIRECTORY as ConnectorDirectoryEntry[]).push(found[0] as ConnectorDirectoryEntry),
    ).toThrow();
  });
});
