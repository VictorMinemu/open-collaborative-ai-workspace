import { describe, expect, it } from "vitest";
import {
  CONNECTOR_DIRECTORY,
  ConnectorDirectoryEntry,
  directoryByAlias,
  findDirectoryEntries,
} from "./connector-directory";
import { CONNECTOR_FIND_LIMITS, ConnectorDirectoryId, normalizeConnectorUrl } from "./connectors";
import { isAllowedInjectionHeader, VaultInjectionScheme } from "./keychain";

const ids = (q: string) => findDirectoryEntries(q).map((e) => e.id);

describe("the curated Tandem directory (07.26 D-25 step 3, D-59)", () => {
  it("at least 15 entries, unique ids and unique normalised URLs, every URL https", () => {
    expect(CONNECTOR_DIRECTORY.length).toBeGreaterThanOrEqual(15);
    expect(CONNECTOR_DIRECTORY.filter((e) => e.kind === "mcp")).toHaveLength(27);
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
      // The 07.26 entries keep their review date; the 07.41 route-marked entries carry the day they were checked.
      if (entry.id === "plaud-mcp") expect(entry.checkedOn).toBe("2026-12-23");
      else if (entry.route === undefined) expect(entry.checkedOn, entry.id).toBe("2026-12-11");
      else expect(entry.checkedOn >= "2026-12-21", entry.id).toBe(true);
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

// Google runs one remote MCP server per product, so each product is its own reviewed entry (one URL per entry).
const GOOGLE = [
  "gmail-mcp",
  "google-drive-mcp",
  "google-calendar-mcp",
  "google-docs-mcp",
  "google-sheets-mcp",
] as const;
const ROUTED = [...GOOGLE, "microsoft-365-mcp", "slack-mcp"] as const;
const byAlias = (words: string) => directoryByAlias(words)?.id ?? null;
const entryById = (id: string) => CONNECTOR_DIRECTORY.find((e) => e.id === id) as ConnectorDirectoryEntry;

describe("07.41 reviewed Google, Microsoft 365 and Slack entries and aliases (D-04, D-02 station 3)", () => {
  it("adds Google, Microsoft 365 and Slack, each needing the company's own app or advanced connections", () => {
    for (const id of ROUTED) {
      const entry = CONNECTOR_DIRECTORY.find((e) => e.id === id);
      expect(entry, id).toBeDefined();
      expect(entry, id).toMatchObject({
        kind: "mcp",
        route: "company_app_or_advanced",
        auth: "oauth",
        transport: "streamable-http",
      });
      expect(entry?.authNote, id).toBeTruthy();
      expect(entry?.checkedOn, id).toBe("2026-12-22");
      expect(ConnectorDirectoryEntry.safeParse(entry).success, id).toBe(true);
    }
  });

  it("each vendor URL is the one its own documentation names", () => {
    expect(entryById("microsoft-365-mcp")).toMatchObject({
      name: "Microsoft 365",
      url: "https://workiq.svc.cloud.microsoft/mcp",
      docsUrl: "https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/overview",
    });
    expect(entryById("slack-mcp")).toMatchObject({
      name: "Slack",
      url: "https://mcp.slack.com/mcp",
      docsUrl: "https://docs.slack.dev/ai/slack-mcp-server/",
    });
    const google: Record<(typeof GOOGLE)[number], string> = {
      "gmail-mcp": "https://gmailmcp.googleapis.com/mcp/v1",
      "google-drive-mcp": "https://drivemcp.googleapis.com/mcp/v1",
      "google-calendar-mcp": "https://calendarmcp.googleapis.com/mcp/v1",
      "google-docs-mcp": "https://docsmcp.googleapis.com/mcp/v1",
      "google-sheets-mcp": "https://sheetsmcp.googleapis.com/mcp/v1",
    };
    for (const id of GOOGLE) {
      expect(entryById(id), id).toMatchObject({
        url: google[id],
        docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
      });
    }
  });

  it("every other entry omits the route marker", () => {
    const others = CONNECTOR_DIRECTORY.filter((e) => !(ROUTED as readonly string[]).includes(e.id));
    expect(others).toHaveLength(22);
    for (const entry of others) expect(entry.route, entry.id).toBeUndefined();
  });

  it("the schema allows route only on an MCP entry and only from the enum", () => {
    const mcp = entryById("notion-mcp");
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, route: "direct" }).success).toBe(true);
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, route: "company_app_or_advanced" }).success).toBe(
      true,
    );
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, route: "composio" }).success).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...mcp, route: "" }).success).toBe(false);
    const rest = entryById("github-api");
    expect(ConnectorDirectoryEntry.safeParse({ ...rest, route: "direct" }).success).toBe(false);
    expect(ConnectorDirectoryEntry.safeParse({ ...rest, route: "company_app_or_advanced" }).success).toBe(
      false,
    );
  });

  it("directoryByAlias resolves a service word to one reviewed entry", () => {
    expect(byAlias("Outlook")).toBe("microsoft-365-mcp");
    expect(byAlias("outlook mail")).toBe("microsoft-365-mcp");
    expect(byAlias("Teams")).toBe("microsoft-365-mcp");
    expect(byAlias("OneDrive")).toBe("microsoft-365-mcp");
    expect(byAlias("info@ de Outlook")).toBe("microsoft-365-mcp");
    expect(byAlias("Microsoft 365")).toBe("microsoft-365-mcp");
    expect(byAlias("gmail")).toBe("gmail-mcp");
    expect(byAlias("  GMAIL  ")).toBe("gmail-mcp");
    expect(byAlias("Google Drive")).toBe("google-drive-mcp");
    expect(byAlias("drive")).toBe("google-drive-mcp");
    expect(byAlias("google calendar")).toBe("google-calendar-mcp");
    expect(byAlias("Google Docs")).toBe("google-docs-mcp");
    expect(byAlias("sheets")).toBe("google-sheets-mcp");
    expect(byAlias("slack")).toBe("slack-mcp");
    expect(byAlias("Sláck")).toBe("slack-mcp");
    expect(byAlias("notion")).toBe("notion-mcp");
    expect(byAlias("jira")).toBe("atlassian-mcp");
    expect(byAlias("zzz")).toBeNull();
    expect(byAlias("")).toBeNull();
    expect(byAlias("x")).toBeNull();
  });

  it("matches whole aliases or names only, never part of a word", () => {
    expect(byAlias("outlooks")).toBeNull();
    expect(byAlias("slacker")).toBeNull();
    expect(byAlias("teamspeak")).toBeNull();
    expect(byAlias("mygmail")).toBeNull();
    expect(byAlias("notio")).toBeNull();
    expect(byAlias("google")).toBeNull();
  });

  it("a name beats an alias, the longer name wins, and two vendors by alias alone resolve to none", () => {
    expect(byAlias("holded")).toBe("holded-mcp");
    expect(byAlias("Holded API")).toBe("holded-api");
    expect(byAlias("github")).toBe("github-mcp");
    expect(byAlias("cloudflare")).toBe("cloudflare-mcp");
    expect(byAlias("cloudflare docs")).toBe("cloudflare-docs-mcp");
    // Outlook (Microsoft) and calendar (Google) by alias alone: ambiguous, the find station asks instead.
    expect(byAlias("outlook calendar")).toBeNull();
    for (const entry of CONNECTOR_DIRECTORY) expect(byAlias(entry.name), entry.id).toBe(entry.id);
  });

  it("an alias is never shared by two entries, apart from the 07.26 same-vendor pairs", () => {
    const owners = new Map<string, Set<string>>();
    for (const entry of CONNECTOR_DIRECTORY) {
      for (const term of [...entry.aliases, entry.name.toLowerCase()]) {
        const set = owners.get(term) ?? new Set<string>();
        set.add(entry.id);
        owners.set(term, set);
      }
    }
    const shared = [...owners].filter(([, set]) => set.size > 1).map(([term]) => term);
    expect(shared.sort()).toEqual(["cloudflare", "github", "holded"]);
    for (const id of ROUTED) {
      for (const alias of entryById(id).aliases) {
        expect(owners.get(alias)?.size, `${id} ${alias}`).toBe(1);
        expect(byAlias(alias), `${id} ${alias}`).toBe(id);
      }
    }
  });

  it("returns the frozen directory entry itself, never a copy", () => {
    const entry = directoryByAlias("outlook");
    expect(entry).toBe(entryById("microsoft-365-mcp"));
    expect(Object.isFrozen(entry)).toBe(true);
  });

  it("findDirectoryEntries finds the new entries by their words", () => {
    expect(ids("slack")).toEqual(["slack-mcp"]);
    expect(ids("gmail")).toEqual(["gmail-mcp"]);
    expect(ids("outlook")).toEqual(["microsoft-365-mcp"]);
    expect(ids("teams")).toEqual(["microsoft-365-mcp"]);
    expect(ids("drive")).toEqual(["google-drive-mcp"]);
    expect(ids("google")).toEqual([...GOOGLE]);
  });
});
