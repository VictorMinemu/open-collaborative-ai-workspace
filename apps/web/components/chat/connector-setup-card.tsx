"use client";

import type { AgentCard, AgentCardConnectorSetup, AgentCardStatus } from "@ocw/contracts";
import { ArrowRight, Globe, Settings2 } from "lucide-react";
import { useState } from "react";
import { ConnectorSetupSheet } from "@/components/connectors/connector-setup-sheet";
import { Button } from "@/components/ui/button";

/**
 * The `connector_setup` card (07.26 D-33; UI-SPEC § 6.7): posted for someone who may configure the bot when they ask it
 * to connect a catalog server that allows bot accounts. It says what the choice is (each person's own account, or one
 * fixed account for everyone who talks to the bot) and opens the G3 sheet. The server composes the view per reader:
 * someone who lost the right to configure the bot gets the reason instead of the button, and the sheet's routes decide
 * again on every act (U-16).
 */

/** The card frame's footer (agent-card.tsx `FOOTER`), copied so the body owns its action. */
const FOOTER = "flex flex-wrap items-center gap-2 border-t bg-muted/35 px-3.5 py-2.5 dark:bg-white/[0.02]";

/** The frame's pill: the bot's setup for this server (UI-SPEC § 6.7). */
export function connectorSetupPillOf(view: Pick<AgentCardConnectorSetup, "state">): {
  status: AgentCardStatus;
  label: string;
} {
  switch (view.state) {
    case "fixed":
      return { status: "succeeded", label: "Fixed account" };
    case "member":
      return { status: "succeeded", label: "Each person's account" };
    default:
      return { status: "info", label: "Not set up" };
  }
}

export function ConnectorSetupCard({
  view,
  agent,
}: {
  messageId: string;
  card: AgentCard;
  view: AgentCardConnectorSetup;
  agent: { id: string; name: string } | null;
}) {
  const [open, setOpen] = useState(false);
  const agentName = agent?.name ?? "This agent";
  const tools = `${view.toolCount} ${view.toolCount === 1 ? "tool" : "tools"}`;
  return (
    <div data-testid="connector-setup" data-state={view.state} className="min-w-0">
      <div className="grid min-w-0 gap-2 px-3.5 pb-3.5">
        <p className="break-words text-[13px] text-muted-foreground leading-5">
          {`${agentName} can use ${view.serverName} with each person's own account, or with one fixed account you connect for everyone who talks to it.`}
        </p>
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs">
          <Globe className="size-3 shrink-0" aria-hidden />
          <span className="min-w-0 truncate font-mono">{view.host}</span>
          <span aria-hidden>·</span>
          <span>{view.authLabel}</span>
          <span aria-hidden>·</span>
          <span>{tools}</span>
        </p>
        {view.canSetUp ? null : (
          <p data-testid="connector-setup-denied" className="text-muted-foreground text-xs">
            {`Only people who manage ${agentName} can set this up.`}
          </p>
        )}
      </div>
      {view.canSetUp ? (
        <div data-testid="agent-card-actions" className={FOOTER}>
          <Button
            size="sm"
            variant="outline"
            data-testid="connector-setup-open"
            onClick={() => setOpen(true)}
            className="ml-auto max-sm:w-full max-lg:h-11"
          >
            <Settings2 aria-hidden />
            Set up
            <ArrowRight aria-hidden />
          </Button>
        </div>
      ) : null}
      <ConnectorSetupSheet
        agentId={view.agentId}
        serverId={open ? view.serverId : null}
        serverName={view.serverName}
        onOpenChange={setOpen}
      />
    </div>
  );
}
