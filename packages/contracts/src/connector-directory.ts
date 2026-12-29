import { z } from "zod";
import { CONNECTOR_FIND_LIMITS, ConnectorDirectoryId, normalizeConnectorUrl } from "./connectors";

/**
 * The curated OCW connector directory (07.26 D-25 step 3, D-59): vendor-official remote MCP servers and REST APIs that
 * `ocw_connector_find` offers as "Checked by OCW", merged with a registry record only when their normalised URLs are
 * equal (`normalizeConnectorUrl`, never names: the registry holds lookalikes).
 *
 * Reviewed by OCW. Every URL was checked against the vendor's own documentation on 2026-12-11 (07.26 RESEARCH Q8); a
 * change needs the same check and a new checkedOn. Vendors not verified stay out (D-59); they still appear through
 * the registry as "Not reviewed".
 *
 * 07.41 (D-04) adds Google, Microsoft 365 and Slack, checked on 2026-12-22. They accept only a registered OAuth client
 * (no CIMD or DCR), so they carry `route: "company_app_or_advanced"`: the connect pipeline uses the company's own app,
 * else advanced connections (07.43). Google runs one MCP server per product, so each product is its own entry.
 */

/**
 * How a reviewed service is signed in to: `direct` (any client, CIMD or DCR; the default when omitted) or
 * `company_app_or_advanced` (only a registered app: the company's own, else advanced connections).
 */
export const ConnectorDirectoryRoute = z.enum(["direct", "company_app_or_advanced"]);
export type ConnectorDirectoryRoute = z.infer<typeof ConnectorDirectoryRoute>;

const HttpsUrl = z
  .string()
  .max(2000)
  .refine((v) => v.startsWith("https://") && normalizeConnectorUrl(v) !== null, { message: "an https URL" });

export const ConnectorDirectoryEntry = z
  .strictObject({
    id: ConnectorDirectoryId,
    name: z.string().min(1).max(80),
    /** Lowercase words a person or a bot may search by (the name's own words are matched too). */
    aliases: z
      .array(
        z
          .string()
          .min(2)
          .max(40)
          .regex(/^[a-z0-9][a-z0-9 .-]*$/, "lowercase"),
      )
      .min(1)
      .max(8),
    kind: z.enum(["mcp", "rest"]),
    /** MCP: the server's remote URL. REST: the API's base URL (the keychain item's allowed host). */
    url: HttpsUrl,
    transport: z.enum(["streamable-http", "sse"]).optional(),
    auth: z.enum(["oauth", "key", "none"]),
    /** REST: the header and scheme the keychain injects the key with (`VaultInjection`). */
    header: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .optional(),
    scheme: z.enum(["bearer", "raw"]).optional(),
    docsUrl: HttpsUrl,
    checkedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD"),
    /** Shown on the admin's sheet: a vendor that needs a pre-registered or reviewed OAuth client. */
    authNote: z.string().min(1).max(200).optional(),
    /** MCP only (07.41 D-04): omitted means `direct`. */
    route: ConnectorDirectoryRoute.optional(),
    /** ADR-0166: the service signs in work or school accounts only (omitted: any), said before a person connects. */
    accounts: z.literal("work").optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "mcp") {
      if (v.transport === undefined) {
        ctx.addIssue({ code: "custom", path: ["transport"], message: "an MCP entry names its transport" });
      }
      if (v.header !== undefined || v.scheme !== undefined) {
        ctx.addIssue({ code: "custom", path: ["header"], message: "an MCP entry has no key header" });
      }
    } else {
      if (v.header === undefined || v.scheme === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["header"],
          message: "a REST entry names its key header and scheme",
        });
      }
      if (v.auth !== "key") {
        ctx.addIssue({ code: "custom", path: ["auth"], message: "a REST entry is used with a key" });
      }
      if (v.transport !== undefined) {
        ctx.addIssue({ code: "custom", path: ["transport"], message: "a REST entry has no MCP transport" });
      }
      if (v.route !== undefined) {
        ctx.addIssue({ code: "custom", path: ["route"], message: "a REST entry has no sign-in route" });
      }
    }
  });
export type ConnectorDirectoryEntry = z.infer<typeof ConnectorDirectoryEntry>;

const ENTRIES: ConnectorDirectoryEntry[] = [
  // ---------------------------------------------------------------- remote MCP servers
  {
    id: "holded-mcp",
    name: "Holded",
    aliases: ["holded"],
    kind: "mcp",
    url: "https://mcp.holded.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://www.holded.com/en-us/developers/mcp",
    checkedOn: "2026-12-11",
  },
  {
    id: "plaud-mcp",
    name: "Plaud",
    aliases: ["plaud", "plaud mcp", "plaud note", "plaud web mcp"],
    kind: "mcp",
    url: "https://mcp.plaud.ai/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://support.plaud.ai/hc/en-us/articles/57751078986265-Plaud-MCP",
    checkedOn: "2026-12-23",
  },
  {
    id: "github-mcp",
    name: "GitHub",
    aliases: ["github"],
    kind: "mcp",
    url: "https://api.githubcopilot.com/mcp/",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl:
      "https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server",
    checkedOn: "2026-12-11",
  },
  {
    id: "notion-mcp",
    name: "Notion",
    aliases: ["notion"],
    kind: "mcp",
    url: "https://mcp.notion.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    checkedOn: "2026-12-11",
  },
  {
    id: "linear-mcp",
    name: "Linear",
    aliases: ["linear"],
    kind: "mcp",
    url: "https://mcp.linear.app/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://linear.app/docs/mcp",
    checkedOn: "2026-12-11",
  },
  {
    id: "stripe-mcp",
    name: "Stripe",
    aliases: ["stripe"],
    kind: "mcp",
    url: "https://mcp.stripe.com",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://docs.stripe.com/mcp",
    checkedOn: "2026-12-11",
  },
  {
    id: "sentry-mcp",
    name: "Sentry",
    aliases: ["sentry"],
    kind: "mcp",
    url: "https://mcp.sentry.dev/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://mcp.sentry.dev/",
    checkedOn: "2026-12-11",
  },
  {
    id: "atlassian-mcp",
    name: "Atlassian",
    aliases: ["atlassian", "jira", "confluence"],
    kind: "mcp",
    url: "https://mcp.atlassian.com/v2/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl:
      "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/",
    checkedOn: "2026-12-11",
  },
  {
    id: "asana-mcp",
    name: "Asana",
    aliases: ["asana"],
    kind: "mcp",
    url: "https://mcp.asana.com/v2/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.asana.com/docs/using-asanas-mcp-server",
    checkedOn: "2026-12-11",
  },
  {
    id: "hubspot-mcp",
    name: "HubSpot",
    aliases: ["hubspot"],
    kind: "mcp",
    url: "https://mcp.hubspot.com",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.hubspot.com/ai-tools/mcp",
    checkedOn: "2026-12-11",
    authNote: "Needs an OAuth app registered in HubSpot first.",
  },
  {
    id: "cloudflare-mcp",
    name: "Cloudflare",
    aliases: ["cloudflare"],
    kind: "mcp",
    url: "https://mcp.cloudflare.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl:
      "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
    checkedOn: "2026-12-11",
  },
  {
    id: "cloudflare-docs-mcp",
    name: "Cloudflare Docs",
    aliases: ["cloudflare docs", "cloudflare"],
    kind: "mcp",
    url: "https://docs.mcp.cloudflare.com/mcp",
    transport: "streamable-http",
    auth: "none",
    docsUrl:
      "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
    checkedOn: "2026-12-11",
  },
  {
    // RESEARCH Q8 row 12: a bearer obtained from client credentials; `/http` is the Streamable HTTP path.
    id: "paypal-mcp",
    name: "PayPal",
    aliases: ["paypal"],
    kind: "mcp",
    url: "https://mcp.paypal.com/http",
    transport: "streamable-http",
    auth: "key",
    docsUrl: "https://developer.paypal.com/ai-tools/mcp-server",
    checkedOn: "2026-12-11",
  },
  {
    id: "square-mcp",
    name: "Square",
    aliases: ["square"],
    kind: "mcp",
    url: "https://mcp.squareup.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developer.squareup.com/docs/mcp",
    checkedOn: "2026-12-11",
  },
  {
    id: "intercom-mcp",
    name: "Intercom",
    aliases: ["intercom"],
    kind: "mcp",
    url: "https://mcp.intercom.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.intercom.com/docs/guides/mcp",
    checkedOn: "2026-12-11",
  },
  {
    id: "figma-mcp",
    name: "Figma",
    aliases: ["figma"],
    kind: "mcp",
    url: "https://mcp.figma.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/",
    checkedOn: "2026-12-11",
  },
  {
    id: "supabase-mcp",
    name: "Supabase",
    aliases: ["supabase"],
    kind: "mcp",
    url: "https://mcp.supabase.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://supabase.com/docs/guides/ai-tools/mcp",
    checkedOn: "2026-12-11",
  },
  {
    id: "vercel-mcp",
    name: "Vercel",
    aliases: ["vercel"],
    kind: "mcp",
    url: "https://mcp.vercel.com",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://vercel.com/docs/agent-resources/vercel-mcp",
    checkedOn: "2026-12-11",
    authNote: "Uses a client Vercel has reviewed; check Vercel's docs before adding.",
  },
  {
    id: "neon-mcp",
    name: "Neon",
    aliases: ["neon"],
    kind: "mcp",
    url: "https://mcp.neon.tech/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
    checkedOn: "2026-12-11",
  },
  {
    id: "box-mcp",
    name: "Box",
    aliases: ["box"],
    kind: "mcp",
    url: "https://mcp.box.com",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developer.box.com/guides/box-mcp/setup",
    checkedOn: "2026-12-11",
    authNote: "Needs an OAuth app created in the Box admin console.",
  },
  // ---------------------------------------------------------------- 07.41: registered apps only (D-04)
  // Google: one Streamable HTTP server per product; OAuth only through a client the company creates in its Google
  // Cloud project ("Use this client for an AI-powered agent"); accounts.google.com offers no DCR.
  {
    id: "gmail-mcp",
    name: "Gmail",
    aliases: ["gmail", "google mail"],
    kind: "mcp",
    url: "https://gmailmcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    checkedOn: "2026-12-22",
    authNote:
      "Needs the company's own Google OAuth client and the Gmail MCP service enabled in its Google Cloud project.",
    route: "company_app_or_advanced",
  },
  {
    id: "google-drive-mcp",
    name: "Google Drive",
    aliases: ["google drive", "drive"],
    kind: "mcp",
    url: "https://drivemcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    checkedOn: "2026-12-22",
    authNote:
      "Needs the company's own Google OAuth client and the Drive MCP service enabled in its Google Cloud project.",
    route: "company_app_or_advanced",
  },
  {
    id: "google-calendar-mcp",
    name: "Google Calendar",
    aliases: ["google calendar", "calendar"],
    kind: "mcp",
    url: "https://calendarmcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    checkedOn: "2026-12-22",
    authNote:
      "Needs the company's own Google OAuth client and the Calendar MCP service enabled in its Google Cloud project.",
    route: "company_app_or_advanced",
  },
  {
    id: "google-docs-mcp",
    name: "Google Docs",
    aliases: ["google docs"],
    kind: "mcp",
    url: "https://docsmcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    checkedOn: "2026-12-22",
    authNote:
      "Needs the company's own Google OAuth client and the Docs MCP service enabled in its Google Cloud project.",
    route: "company_app_or_advanced",
  },
  {
    id: "google-sheets-mcp",
    name: "Google Sheets",
    aliases: ["google sheets", "sheets"],
    kind: "mcp",
    url: "https://sheetsmcp.googleapis.com/mcp/v1",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    checkedOn: "2026-12-22",
    authNote:
      "Needs the company's own Google OAuth client and the Sheets MCP service enabled in its Google Cloud project.",
    route: "company_app_or_advanced",
  },
  {
    // Work IQ MCP: one endpoint for mail, calendar, Teams, OneDrive and SharePoint; Entra delegated sign-in.
    id: "microsoft-365-mcp",
    name: "Microsoft 365",
    aliases: ["outlook", "teams", "onedrive", "sharepoint", "exchange", "office", "microsoft", "work iq"],
    kind: "mcp",
    url: "https://workiq.svc.cloud.microsoft/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/overview",
    checkedOn: "2026-12-22",
    authNote:
      "Needs the company's own Microsoft Entra app registration (delegated sign-in) and Work IQ enabled.",
    route: "company_app_or_advanced",
    accounts: "work",
  },
  {
    id: "slack-mcp",
    name: "Slack",
    aliases: ["slack"],
    kind: "mcp",
    url: "https://mcp.slack.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    docsUrl: "https://docs.slack.dev/ai/slack-mcp-server/",
    checkedOn: "2026-12-22",
    authNote:
      "Needs the company's own Slack app (internal or Marketplace); Slack offers no dynamic registration.",
    route: "company_app_or_advanced",
  },
  // ---------------------------------------------------------------- REST APIs with a key
  // No Stripe REST (marked assumed in research) and no Notion REST (it needs a second `Notion-Version` header the
  // keychain cannot add).
  {
    id: "holded-api",
    name: "Holded API",
    aliases: ["holded"],
    kind: "rest",
    url: "https://api.holded.com/api/v2",
    auth: "key",
    header: "Authorization",
    scheme: "bearer",
    docsUrl: "https://www.holded.com/es/desarrolladores/autenticacion",
    checkedOn: "2026-12-11",
  },
  {
    id: "github-api",
    name: "GitHub API",
    aliases: ["github"],
    kind: "rest",
    url: "https://api.github.com",
    auth: "key",
    header: "Authorization",
    scheme: "bearer",
    docsUrl: "https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api",
    checkedOn: "2026-12-11",
  },
];

/** The directory, in review order (MCP servers, then REST APIs). Frozen to the entries' aliases. */
export const CONNECTOR_DIRECTORY: readonly ConnectorDirectoryEntry[] = Object.freeze(
  ENTRIES.map((e) => Object.freeze({ ...e, aliases: Object.freeze([...e.aliases]) as string[] })),
);

/** Trim, drop diacritics (NFKD), lowercase and collapse spaces. */
export function normalizeQuery(raw: string): string {
  return raw.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * The entries a find query names: an alias or the lowercased name equals one of the query's words, or starts with the
 * whole query. Fewer than 2 characters finds nothing. Directory order, MCP entries first, at most
 * `CONNECTOR_FIND_LIMITS.perGroup` per kind; always a new array.
 */
export function findDirectoryEntries(query: string): ConnectorDirectoryEntry[] {
  const q = normalizeQuery(query);
  if (q.length < 2) return [];
  const words = new Set(q.split(" "));
  const matches = (e: ConnectorDirectoryEntry) =>
    [...e.aliases, e.name.toLowerCase()].some((term) => words.has(term) || term.startsWith(q));
  const pick = (kind: ConnectorDirectoryEntry["kind"]) =>
    CONNECTOR_DIRECTORY.filter((e) => e.kind === kind && matches(e)).slice(0, CONNECTOR_FIND_LIMITS.perGroup);
  return [...pick("mcp"), ...pick("rest")];
}

/** Whether `term` occurs in the normalised `q` as whole words (bounded by the start, the end or a non-letter). */
function hasWholeTerm(q: string, term: string): boolean {
  let from = 0;
  for (;;) {
    const at = q.indexOf(term, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : q.charAt(at - 1);
    const after = q.charAt(at + term.length);
    if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
    from = at + 1;
  }
}

/**
 * The one reviewed entry a person's or a bot's words name (07.41 D-02 station 3: "Outlook" → Microsoft 365), or null.
 * Words are normalised like a find query (NFKD, lowercase) and matched by whole alias or whole name, never part of a
 * word. A name beats an alias and the longest matched name wins ("Holded API" over "Holded"). Without a name, the
 * aliases must all point at one entry; two entries by alias alone ("outlook calendar") is ambiguous and gives null, so
 * the find station asks instead of guessing. Returns the frozen directory entry itself.
 */
export function directoryByAlias(words: string): ConnectorDirectoryEntry | null {
  const q = normalizeQuery(words);
  if (q.length < 2) return null;
  let byName: { entry: ConnectorDirectoryEntry; length: number; tied: boolean } | null = null;
  const byAlias = new Set<ConnectorDirectoryEntry>();
  for (const entry of CONNECTOR_DIRECTORY) {
    const name = normalizeQuery(entry.name);
    if (hasWholeTerm(q, name)) {
      if (byName === null || name.length > byName.length)
        byName = { entry, length: name.length, tied: false };
      else if (name.length === byName.length) byName.tied = true;
    } else if (entry.aliases.some((alias) => hasWholeTerm(q, alias))) {
      byAlias.add(entry);
    }
  }
  if (byName !== null) return byName.tied ? null : byName.entry;
  if (byAlias.size !== 1) return null;
  return [...byAlias][0] ?? null;
}
