"use client";

import {
  type BotAccountModeRequest,
  BotConnectorSetup,
  BotConnectorTestResponse,
  ConnectorFindPersonResponse,
  type ConnectorFindRequest,
  ConnectorOfferActionResponse,
  ConnectorProposal,
  ConnectStartResponse,
  type CreateConnectorProposalRequest,
  type SetConnectorApproval,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { capabilityKeys } from "./capability-queries";
import { refreshCard } from "./card-queries";

/**
 * Phase 07.26 (D-25, D-27, D-29…D-33): the person's side of connector find and bot accounts. Every act waits for the
 * server (nothing optimistic): the card route reads URLs and names from the card it stored, never from the body
 * (T-0726-28-T), and every bot-account route re-checks `bot.configure` and `mcp.manage` (U-16). No response carries a
 * credential: the setup says only whether, and as whom, the bot's fixed account is connected.
 */
export const botConnectorKeys = {
  /** UI-SPEC § 3.8: the G3 sheet's data for one bot and one server. */
  setup: (agentId: string, serverId: string) => ["bot-connector", agentId, serverId] as const,
};

/** UI-SPEC § 3.8: the member's own proposals (plan 21's list), invalidated here by literal so no import is needed. */
const MY_PROPOSALS_KEY = ["my-connector-proposals"] as const;

function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

const base = (agentId: string, serverId: string) => `/api/v1/agents/${agentId}/connectors/${serverId}`;

/** `GET /agents/:id/connectors/:serverId/setup`: the server, its rules, the account choice and the bot's connection. */
export function useBotConnectorSetup(agentId: string, serverId: string, enabled = true) {
  return useQuery({
    enabled: enabled && agentId !== "" && serverId !== "",
    queryKey: botConnectorKeys.setup(agentId, serverId),
    queryFn: ({ signal }) =>
      api.get(`${base(agentId, serverId)}/setup`, { schema: BotConnectorSetup, signal }),
    retry: noRetryOn4xx,
  });
}

/** After any account act: the sheet's data and the bot's tool list (a fixed account changes what the bot can use). */
function useInvalidateBotConnector(agentId: string, serverId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: botConnectorKeys.setup(agentId, serverId) });
    void qc.invalidateQueries({ queryKey: capabilityKeys.bot(agentId) });
  };
}

export function useConnectorApproval(agentId: string, serverId: string) {
  const invalidate = useInvalidateBotConnector(agentId, serverId);
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetConnectorApproval) =>
      api.put(`${base(agentId, serverId)}/approval`, { body, schema: BotConnectorSetup }),
    onSuccess: (setup) => qc.setQueryData(botConnectorKeys.setup(agentId, serverId), setup),
    onSettled: () => {
      invalidate();
      void qc.invalidateQueries({ queryKey: ["approvals"] });
    },
  });
}

/** `PUT …/account { mode }`: each person's own account, or a fixed account for this bot (the server decides who may). */
export function useBotAccountMode(agentId: string, serverId: string) {
  const invalidate = useInvalidateBotConnector(agentId, serverId);
  return useMutation({
    mutationFn: (body: BotAccountModeRequest) => api.put(`${base(agentId, serverId)}/account`, { body }),
    onSettled: invalidate,
  });
}

/** `POST …/connect`: the provider's authorize URL with a bot-bound state; the caller sends the whole page there. */
export function useBotConnectorConnect(agentId: string, serverId: string) {
  return useMutation({
    mutationFn: () => api.post(`${base(agentId, serverId)}/connect`, { schema: ConnectStartResponse }),
  });
}

/** `PUT …/secret`: the bot's fixed key. Write-only: the value is sent once and never read back. */
export function useBotConnectorSecret(agentId: string, serverId: string) {
  const invalidate = useInvalidateBotConnector(agentId, serverId);
  return useMutation({
    mutationFn: (value: string) => api.put(`${base(agentId, serverId)}/secret`, { body: { value } }),
    onSettled: invalidate,
  });
}

/** `DELETE …/connection`: disconnects the bot's fixed account and deletes its credential. */
export function useBotConnectorDisconnect(agentId: string, serverId: string) {
  const invalidate = useInvalidateBotConnector(agentId, serverId);
  return useMutation({
    mutationFn: () => api.del(`${base(agentId, serverId)}/connection`),
    onSettled: invalidate,
  });
}

/** `POST …/test`: lists the tools with the account the bot will use (its fixed one, or the viewer's own). */
export function useBotConnectorTest(agentId: string, serverId: string) {
  return useMutation({
    mutationFn: () => api.post(`${base(agentId, serverId)}/test`, { schema: BotConnectorTestResponse }),
  });
}

/**
 * The body of `POST /cards/:messageId/connector-offer`: only the act, the candidate's index and the note. The server
 * reads the URL, the names and the directory id from the card it stored (T-0726-28-T); `key` names no candidate.
 */
export type ConnectorOfferAction =
  | { action: "propose"; candidate: number; note?: string }
  | { action: "add"; candidate: number }
  | { action: "key" };

/** A connector offer card's act; afterwards the server's per-viewer view decides the card's state. */
export function useConnectorOfferAction(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ConnectorOfferAction) =>
      api.post(`/api/v1/cards/${messageId}/connector-offer`, { body, schema: ConnectorOfferActionResponse }),
    onSuccess: (res) => {
      if (res.kind === "proposed") void qc.invalidateQueries({ queryKey: MY_PROPOSALS_KEY });
    },
    onSettled: () => refreshCard(qc, messageId),
  });
}

/** R10: the person's own find (`POST /connectors/find`), optionally for one of their bots. */
export function useConnectorFind() {
  return useMutation({
    mutationFn: (body: ConnectorFindRequest) =>
      api.post("/api/v1/connectors/find", { body, schema: ConnectorFindPersonResponse }),
  });
}

/** `POST /connector-proposals`: a member proposes an MCP server by URL (Settings › Connections). */
export function useCreateConnectorProposal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateConnectorProposalRequest) =>
      api.post("/api/v1/connector-proposals", { body, schema: ConnectorProposal }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: MY_PROPOSALS_KEY }),
  });
}
