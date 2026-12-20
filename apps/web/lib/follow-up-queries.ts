"use client";
import {
  FollowUpCreate,
  FollowUpDecision,
  FollowUpEdit,
  FollowUpList,
  FollowUpSources,
  type FollowUpTerms,
  FollowUpView,
} from "@ocw/contracts";
import { api } from "./api";
import { useBackgroundRead } from "./background-keys";
import { changeProblem, retryableRequest, useBackgroundWrite } from "./background-write";

const collection = (id: string) => `/api/v1/background/${encodeURIComponent(id)}`;
const item = (id: string) => `/api/v1/follow-ups/${encodeURIComponent(id)}`;
const page = (cursor: string | null) => (cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");
export const useFollowUps = (agentId: string, cursor: string | null, enabled = true) =>
  useBackgroundRead(
    agentId,
    "follow-ups",
    cursor ? `page-${cursor}` : null,
    `${collection(agentId)}/follow-ups${page(cursor)}`,
    FollowUpList,
    enabled,
  );
export const useFollowUp = (agentId: string, id: string | null) =>
  useBackgroundRead(agentId, "follow-ups", id ?? "disabled-detail", item(id ?? ""), FollowUpView, !!id);
export const useFollowSources = (agentId: string, cursor: string | null) =>
  useBackgroundRead(
    agentId,
    "sources",
    cursor,
    `${collection(agentId)}/sources${page(cursor)}`,
    FollowUpSources,
  );

type Saved = FollowUpCreate | FollowUpEdit;
export function saveTerms(terms: FollowUpTerms, view?: FollowUpView, previous?: Saved): Saved {
  const input = { terms, requestId: crypto.randomUUID() };
  return retryableRequest(
    view ? FollowUpEdit.parse({ ...input, expectedVersion: view.version }) : FollowUpCreate.parse(input),
    previous,
  );
}
type Simple = Exclude<FollowUpDecision["action"], "criterion">;
export type FollowIntent = { action: Simple } | { action: "criterion"; criterionId: string; met: boolean };
export function followChange(view: FollowUpView, intent: FollowIntent, previous?: FollowUpDecision) {
  if (intent.action === "confirm" && (view.status !== "draft" || !view.source))
    throw new Error("Unavailable");
  const input = FollowUpDecision.parse({
    ...intent,
    requestId: crypto.randomUUID(),
    expectedVersion: view.version,
    ...(intent.action === "confirm" ? { actionHash: view.actionHash } : {}),
    ...(intent.action === "criterion" ? { sourceVersion: view.sourceVersion } : {}),
  });
  return retryableRequest(input, previous);
}
export type FollowAction =
  | { kind: "draft"; id: string | null; body: Saved }
  | { kind: "decision"; id: string; body: FollowUpDecision };
export const useFollowWrite = (agentId: string) =>
  useBackgroundWrite(agentId, "follow-ups", async (input: FollowAction) => {
    if (input.kind === "decision")
      return api.post(`${item(input.id)}/decisions`, {
        body: FollowUpDecision.parse(input.body),
        schema: FollowUpView,
      });
    return input.id
      ? api.patch(item(input.id), { body: FollowUpEdit.parse(input.body), schema: FollowUpView })
      : api.post(`${collection(agentId)}/follow-ups`, {
          body: FollowUpCreate.parse(input.body),
          schema: FollowUpView,
        });
  });
export function followProblem(status: number, code?: string) {
  return code === "model_unavailable"
    ? "Choose an available model or use rule-based checks."
    : changeProblem(status);
}
