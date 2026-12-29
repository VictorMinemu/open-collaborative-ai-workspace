import type { WebResearchSettingsView } from "@ocw/contracts";
import { Badge } from "@/components/ui/badge";

export function ModelLayerRow({
  botHostedSearch,
}: {
  botHostedSearch: WebResearchSettingsView["botHostedSearch"];
}) {
  return (
    <li className="grid gap-1 px-4 py-3 text-muted-foreground text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground text-sm">ChatGPT plan search</span>
        <Badge variant="outline">AI chats on a ChatGPT plan</Badge>
      </div>
      <p>AI chats on a ChatGPT plan use the plan's own search and then read pages with Tandem's reader.</p>
      {botHostedSearch === "off" && (
        <p>
          Bots: not used. Tandem can't yet see when it runs, so it couldn't mark the turn as outside content.
        </p>
      )}
    </li>
  );
}
