import { normalizeQuery } from "./connector-directory";

// The words people use for the most common services, and what can be offered before the company turns advanced
// connections on. Never the list of what connects: that is the provider's own catalogue, read live (ADR-0174).
// Names are explicit because a suite name alone cannot choose which account to connect.
export const ADVANCED_TOOLKITS = [
  ["gmail-mcp", "gmail", "Gmail", "google mail"],
  ["google-drive-mcp", "googledrive", "Google Drive", "drive"],
  ["google-calendar-mcp", "googlecalendar", "Google Calendar", "calendar"],
  ["google-sheets-mcp", "googlesheets", "Google Sheets", "sheets"],
  ["google-docs-mcp", "googledocs", "Google Docs", "docs"],
  ["microsoft-365-mcp", "outlook", "Outlook", "exchange"],
  ["microsoft-365-mcp", "microsoft_teams", "Microsoft Teams", "teams"],
  ["microsoft-365-mcp", "one_drive", "OneDrive", "one drive"],
  ["microsoft-365-mcp", "share_point", "SharePoint", "share point"],
  ["slack-mcp", "slack", "Slack"],
  ["github-mcp", "github", "GitHub"],
  ["hubspot-mcp", "hubspot", "HubSpot"],
  ["asana-mcp", "asana", "Asana"],
  ["box-mcp", "box", "Box"],
  // ADR-0167: no directory entry, so no company app of our own. X has no app of the provider's, and TikTok's guidelines
  // refuse a tool that only uploads to the accounts its own team manages.
  ["", "instagram", "Instagram"],
  ["", "facebook", "Facebook", "facebook page", "facebook pages"],
  ["", "linkedin", "LinkedIn"],
].map(([entryId, slug, name, ...aliases]) => ({
  entryId,
  slug: slug!,
  name: name!,
  aliases: [normalizeQuery(name!), ...aliases],
}));

export function composioToolkitFor(entryId: string, said: string) {
  const q = normalizeQuery(said);
  const found = ADVANCED_TOOLKITS.find(
    (t) =>
      (t.entryId === entryId ||
        (entryId === "google-workspace-mcp" && t.name.startsWith("Google")) ||
        (entryId === "google-workspace-mcp" && t.slug === "gmail")) &&
      t.aliases.includes(q),
  );
  return found ? { slug: found.slug, name: found.name } : null;
}
export const toolkitName = (slug: string) => ADVANCED_TOOLKITS.find((t) => t.slug === slug)?.name ?? null;
