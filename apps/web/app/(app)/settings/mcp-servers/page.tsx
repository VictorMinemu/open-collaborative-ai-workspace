import { Plug } from "lucide-react";
import type { Metadata } from "next";
import { AdvancedConnectionsSettings } from "@/components/connectors/advanced-connections-settings";
import { McpServersSettings } from "@/components/mcp/mcp-servers-settings";
import { ExternalMcpSettings } from "@/components/settings/external-mcp-settings";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "MCP servers" };

export default function SettingsMcpServersPage() {
  return (
    <>
      <PageHeader
        title="MCP servers"
        icon={<Plug />}
        description="Manage bot connections and external workspace access"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <McpServersSettings />
        <ExternalMcpSettings />
        <AdvancedConnectionsSettings />
      </div>
    </>
  );
}
