"use client";

import {
  type AgentCard,
  type AgentCardConnectorOffer,
  type ConnectorOfferActionResponse,
  PROPOSAL_SENTENCES,
  type ProposalRefusalCode,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  type ProposeCardOutcome,
  ProposeConnectorDialog,
} from "@/components/connectors/propose-connector-dialog";
import {
  type VaultDialogContext,
  type VaultDialogMode,
  VaultItemDialog,
} from "@/components/keychain/vault-item-dialog";
import { McpServerDialog, type McpServerPrefill } from "@/components/mcp/mcp-server-dialog";
import { errorMessage, isApiError } from "@/lib/api";
import { type ConnectorOfferAction, useConnectorOfferAction } from "@/lib/bot-connector-queries";
import { refreshCard } from "@/lib/card-queries";
import { useKeychain, useVaultItem } from "@/lib/keychain-queries";
import { useMcpServers } from "@/lib/mcp-queries";
import { useCan } from "@/lib/permissions";
import { ConnectorOfferBody, type ConnectorOfferOutcome } from "./connector-offer-body";

/**
 * The `connector_offer` card, wired (07.26 D-25, D-27; UI-SPEC § 6.2–6.6): the body plus its acts. Every act goes through
 * `POST /cards/:messageId/connector-offer` with only the act and the candidate's index; the server reads the URL, the
 * names and the directory id from the card it stored (T-0726-28-T) and answers what to open: the MCP server dialog
 * prefilled (an admin's Add to the organization), the keychain dialog prefilled with the agent checked (Add a key), or an
 * existing key to let the agent use. Nothing is saved until the person saves in that dialog, which decides as any add.
 * Afterwards the server's per-viewer view decides the card's state (`refreshCard`); nothing here is optimistic.
 */

const OFFLINE = "You're offline. Try again when you're back online.";

/** Which dialog the card has open. */
export type ConnectorOfferDialog =
  | { kind: "propose"; candidate: number }
  | { kind: "mcp"; prefill: McpServerPrefill }
  | { kind: "vault"; mode: Extract<VaultDialogMode, { kind: "new" }>; context: VaultDialogContext }
  | { kind: "vault_item"; itemId: string };

/** What the card opens after the server answered an act (a sent proposal opens nothing). */
export function offerDialogOf(
  res: ConnectorOfferActionResponse,
  ctx: { service: string; agentName: string },
): ConnectorOfferDialog | null {
  switch (res.kind) {
    case "mcp_prefill":
      return { kind: "mcp", prefill: { ...res.prefill } };
    case "vault_prefill": {
      const p = res.prefill;
      return {
        kind: "vault",
        mode: {
          kind: "new",
          scope: "personal",
          prefill: {
            name: p.name,
            hosts: [...p.hosts],
            header: p.header,
            // The keychain's API-key form sends a header with or without "Bearer"; Basic is its own kind.
            scheme: p.scheme === "bearer" ? "bearer" : "raw",
            agentIds: [...p.agentIds],
          },
        },
        context: { service: ctx.service, agent: ctx.agentName, host: p.hosts[0] ?? "" },
      };
    }
    case "vault_item":
      return { kind: "vault_item", itemId: res.itemId };
    default:
      return null;
  }
}

/** A refused card act, in UI-SPEC's words (§ 6.4) or the offline sentence. */
export function offerErrorText(err: unknown): string {
  if (isApiError(err) && err.isNetwork) return OFFLINE;
  if (isApiError(err) && err.code in PROPOSAL_SENTENCES) {
    return PROPOSAL_SENTENCES[err.code as ProposalRefusalCode];
  }
  return errorMessage(err);
}

/**
 * The dialogs a connector offer opens, by state: the Propose dialog in card mode (a read-only summary of the chosen
 * candidate), the MCP server dialog (sandbox and sign-in URLs from the registry the admin may read), the keychain dialog
 * prefilled, or the edit dialog of the asker's existing key.
 */
export function ConnectorOfferDialogs({
  dialog,
  messageId,
  view,
  canAdd,
  onClose,
  onRefused,
}: {
  dialog: ConnectorOfferDialog | null;
  messageId: string;
  view: AgentCardConnectorOffer;
  canAdd: boolean;
  onClose: (kind: ConnectorOfferDialog["kind"]) => void;
  onRefused?: ((outcome: ProposeCardOutcome) => void) | undefined;
}) {
  const variant = view.variant;
  const proposed = dialog?.kind === "propose" ? view.candidates[dialog.candidate] : undefined;
  const servers = useMcpServers(canAdd && variant === "add").data;
  const keychain = useKeychain(variant === "key").data;
  const item = useVaultItem(dialog?.kind === "vault_item" ? dialog.itemId : null).data;
  const vaultMode: VaultDialogMode | null =
    dialog?.kind === "vault"
      ? dialog.mode
      : dialog?.kind === "vault_item" && item
        ? { kind: "edit", item, replace: false }
        : null;
  return (
    <>
      {dialog?.kind === "propose" && proposed ? (
        <ProposeConnectorDialog
          open
          onOpenChange={(open) => {
            if (!open) onClose("propose");
          }}
          mode={{
            kind: "card",
            messageId,
            candidate: dialog.candidate,
            summary: {
              serviceName: view.serviceName,
              name: proposed.name,
              source: proposed.source,
              host: proposed.host,
              auth: proposed.auth,
            },
          }}
          onRefused={onRefused}
        />
      ) : null}
      {variant === "add" ? (
        <McpServerDialog
          open={dialog?.kind === "mcp"}
          server={null}
          prefill={dialog?.kind === "mcp" ? dialog.prefill : undefined}
          sandbox={servers?.sandbox ?? { available: false, servers: [] }}
          oauth={servers?.oauth}
          onOpenChange={(open) => {
            if (!open) onClose("mcp");
          }}
        />
      ) : null}
      {variant === "key" ? (
        <VaultItemDialog
          mode={vaultMode}
          units={keychain?.manageableUnits ?? []}
          context={dialog?.kind === "vault" ? dialog.context : undefined}
          onOpenChange={(open) => {
            if (!open && dialog) onClose(dialog.kind);
          }}
        />
      ) : null}
    </>
  );
}

export function ConnectorOfferCard({
  messageId,
  card,
  view,
  agent,
}: {
  messageId: string;
  card: AgentCard;
  view: AgentCardConnectorOffer;
  agent: { id: string; name: string } | null;
}) {
  const qc = useQueryClient();
  const act = useConnectorOfferAction(messageId);
  const canAdd = useCan("mcp.manage");
  const [dialog, setDialog] = useState<ConnectorOfferDialog | null>(null);
  const [outcome, setOutcome] = useState<ConnectorOfferOutcome | null>(null);
  // A key dialog closed: when the server's view turns to Key added, say so once.
  const [awaitingKey, setAwaitingKey] = useState(false);
  const agentName = agent?.name ?? "This agent";
  const service = view.serviceName;

  useEffect(() => {
    if (!awaitingKey || view.state !== "key_added") return;
    setAwaitingKey(false);
    toast.success(`Key added. ${agentName} can use it now.`);
  }, [awaitingKey, view.state, agentName]);

  async function run(body: ConnectorOfferAction) {
    try {
      const res = await act.mutateAsync(body);
      setDialog(offerDialogOf(res, { service, agentName }));
    } catch (err) {
      toast.error(offerErrorText(err));
    }
  }

  function close(kind: ConnectorOfferDialog["kind"]) {
    setDialog(null);
    if (kind === "vault" || kind === "vault_item") setAwaitingKey(true);
    void refreshCard(qc, messageId);
  }

  return (
    <>
      <ConnectorOfferBody
        view={view}
        agentName={agentName}
        canAct={view.state !== "read_only"}
        canAdd={canAdd}
        busy={act.isPending}
        proposedAt={card.updatedAt}
        outcome={outcome}
        onPropose={(candidate) => {
          setOutcome(null);
          setDialog({ kind: "propose", candidate });
        }}
        onAdd={(candidate) => void run({ action: "add", candidate })}
        onAddKey={() => void run({ action: "key" })}
        onLetAgentUse={() => void run({ action: "key" })}
      />
      <ConnectorOfferDialogs
        dialog={dialog}
        messageId={messageId}
        view={view}
        canAdd={canAdd}
        onClose={close}
        onRefused={setOutcome}
      />
    </>
  );
}
