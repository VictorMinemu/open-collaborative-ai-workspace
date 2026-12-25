import type { AgentCard } from "@ocw/contracts";

/** Only the server's Tool and Source pair identifies the connector. Argument labels can repeat either name. */
export function mcpSource(card: AgentCard) {
  const link = card.approval;
  const [tool, source] = card.fields;
  if (
    !card.platformOwned ||
    link?.kind !== "tool.call" ||
    link.browser ||
    (link.display !== "exact" && link.display !== "review_only") ||
    tool?.label !== "Tool" ||
    source?.label !== "Source"
  )
    return null;
  const provider = source.value.replace(/ · (MCP server|your account|this bot's fixed account)$/, "");
  return provider === source.value ? null : { provider, tool: tool.value, source: source.value };
}

// Model Context Protocol mark, adapted for both themes from github.com/modelcontextprotocol/docs/blob/573dc60/favicon.svg.
export function McpLogo() {
  return (
    <svg
      role="img"
      aria-label="MCP"
      className="size-5 shrink-0 text-foreground"
      viewBox="0 0 180 180"
      fill="none"
      stroke="currentColor"
      strokeWidth="12"
      strokeLinecap="round"
    >
      <path d="M18 84.85 85.88 16.97a24 24 0 0 1 33.94 33.94l-51.26 51.27" />
      <path d="m69.27 101.47 50.55-50.56a24 24 0 0 1 33.95 0l.35.36a24 24 0 0 1 0 33.94L92.72 146.6a8 8 0 0 0 0 11.31l12.61 12.61" />
      <path d="M102.85 33.94 52.65 84.15a24 24 0 0 0 33.94 33.94l50.2-50.21" />
    </svg>
  );
}
