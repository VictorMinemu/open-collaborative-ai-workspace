"use client";

import {
  CreatePermissionRuleRequest,
  DelegationMandate,
  DelegationMandates,
  DelegationPolicyRevision,
  delegationConfirmationChoices,
  delegationRuleChoices,
  EventTypes,
  Ok,
  PermissionRule,
  privateAction,
  type RequestDelegation,
  topic,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { isApiError } from "./api";
import { clockFormat } from "./clock";
import { orgKeys } from "./org-queries";
import { privateRequest } from "./private-actions";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

export type GrantItem = DelegationMandate["permissions"][number];
export const delegationKey = (org: string, user: string, review: boolean) =>
  ["delegations", org, user, review ? "review" : "mine"] as const;
export function delegationState(pair: Pick<DelegationMandate, "status" | "permissionsReady">) {
  switch (pair.status) {
    case "active":
      return pair.permissionsReady ? "Active" : "Unavailable";
    case "requested":
      return pair.permissionsReady ? "Waiting for confirmation" : "Waiting for permissions";
    case "declined":
      return "Declined";
    case "revoked":
      return "Ended";
    case "expired":
      return "Expired";
  }
}
export function permissionScope(pair: DelegationMandate) {
  return pair.selection.operation === "create"
    ? pair.scopeName
    : pair.unitId
      ? (pair.unitName ?? "Unit unavailable")
      : "This organization";
}
export function grantSubject(pair: DelegationMandate, item: GrantItem) {
  return item.subjectKind === "agent" ? pair.actor : pair.requester;
}
export function delegationGrant(pair: DelegationMandate, item: GrantItem) {
  if (
    pair.status !== "requested" ||
    item.ruleId ||
    item.permission === "bot.manage" ||
    item.state !== "missing" ||
    !pair.permissions.some(
      (x) =>
        x.subjectKind === item.subjectKind &&
        x.permission === item.permission &&
        x.state === item.state &&
        x.ruleId === null,
    )
  )
    return null;
  return CreatePermissionRuleRequest.parse({
    subjectKind: item.subjectKind,
    subjectId: grantSubject(pair, item).id,
    permission: item.permission,
    scopeUnitId: pair.unitId,
    tool: null,
    pathPrefix: null,
    effect: "allow",
  });
}
export function reviewDate(date: string) {
  return clockFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(date));
}

const root = "/api/v1/delegations";
export const requestPairing = (body: RequestDelegation, signal: AbortSignal) =>
  privateRequest(root, DelegationMandate, { body, signal });
export const endPairing = (pair: DelegationMandate, op: "decline" | "revoke", signal: AbortSignal) =>
  privateRequest(`${root}/${pair.id}/${op}`, DelegationMandate, {
    body: { revision: pair.revision },
    signal,
  });
export const removeGrant = (ruleId: string, signal: AbortSignal) =>
  privateRequest(`/api/v1/permission-rules/${ruleId}`, Ok, { method: "DELETE", signal });

/** Verify a single immutable projection per action. Confirming a pair has no rule side effects. */
export async function pairingChange(pair: DelegationMandate) {
  if (pair.status !== "requested" || !pair.permissionsReady || Date.parse(pair.expiresAt) <= Date.now())
    throw new Error("Unavailable");
  const action = await privateAction(
    "delegation.confirm",
    pair.id,
    pair.revision,
    delegationConfirmationChoices(pair),
  );
  return {
    action,
    summary: `Allow ${pair.actor.name} to propose ${pair.selection.operation === "create" ? "team bot creation" : "team bot edits"} for ${pair.requester.name} in ${pair.scopeName} until ${reviewDate(pair.expiresAt)}. Fields include ${pair.fields.join(" and ")}. Each change still needs approval.`,
    apply: async (proof: string, signal: AbortSignal) => {
      await privateRequest(`${root}/${pair.id}/confirm`, DelegationMandate, {
        proof,
        signal,
        body: { revision: pair.revision, commitment: pair.commitment },
      });
    },
  };
}
export async function grantChange(
  orgId: string,
  pair: DelegationMandate,
  item: GrantItem,
  signal: AbortSignal,
) {
  const rule = delegationGrant(pair, item);
  if (!rule) throw new Error("Unavailable");
  const { revision } = await privateRequest(
    "/api/v1/permission-rules/delegation-revision",
    DelegationPolicyRevision,
    { method: "GET", signal },
  );
  const action = await privateAction("delegation.rule", orgId, revision, delegationRuleChoices(rule));
  return {
    action,
    summary: `Allow ${rule.permission} for ${item.subjectKind === "agent" ? "bot" : "member"} ${grantSubject(pair, item).name} in ${permissionScope(pair)}. This organization permission remains until removed. Pairing requires a separate decision.`,
    apply: async (proof: string, signal: AbortSignal) => {
      await privateRequest("/api/v1/permission-rules", PermissionRule, { body: rule, proof, signal });
    },
  };
}

const sync = "ocw-delegations";
export function useDelegations(review: boolean) {
  const me = useMe({ enabled: false });
  const qc = useQueryClient();
  const who = me.isError ? null : me.data;
  const org = who?.organization.id ?? "",
    user = who?.user.id ?? "",
    session = who?.sessionId;
  const key = delegationKey(org, user, review);
  const query = useQuery({
    queryKey: key,
    enabled: !!session,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: ({ signal }) =>
      privateRequest(review ? "/api/v1/delegations/review" : root, DelegationMandates, {
        method: "GET",
        signal,
      }),
  });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const current = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["delegations", org] });
    void qc.invalidateQueries({ queryKey: orgKeys.rules });
  }, [org, qc]);
  const changed = useCallback(() => {
    refresh();
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(sync);
      channel.postMessage("changed");
      channel.close();
    }
  }, [refresh]);
  useTopic(org ? topic("org", org) : null, (frame) => {
    if (
      frame.op === "ev" &&
      (frame.type === EventTypes.permissionRulesUpdated ||
        frame.type === EventTypes.unitsUpdated ||
        frame.type === EventTypes.memberUpdated ||
        frame.type === EventTypes.agentUpdated ||
        frame.type === EventTypes.agentDeleted)
    )
      refresh();
  });
  useEffect(() => {
    if (!session) return;
    const bus = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(sync) : null;
    if (bus) bus.onmessage = () => refresh();
    function dismiss() {
      current.current?.abort();
      current.current = null;
      setBusy(false);
    }
    function resume() {
      refresh();
    }
    function hide() {
      if (document.hidden) dismiss();
    }
    window.addEventListener("online", resume);
    window.addEventListener("pagehide", dismiss);
    document.addEventListener("visibilitychange", hide);
    return () => {
      current.current?.abort();
      current.current = null;
      bus?.close();
      window.removeEventListener("online", resume);
      window.removeEventListener("pagehide", dismiss);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [refresh, session]);
  const items = who && !query.isFetching && !query.isError ? query.data?.items : undefined;
  useEffect(() => {
    const until = Math.min(
      ...(items ?? [])
        .filter((p) => p.status === "active" || p.status === "requested")
        .map((p) => Date.parse(p.expiresAt)),
    );
    if (!Number.isFinite(until)) return;
    const timer = window.setTimeout(
      refresh,
      Math.min(2_000_000_000, Math.max(1000, until - Date.now() + 50)),
    );
    return () => window.clearTimeout(timer);
  }, [items, refresh]);
  const run = async (operation: (signal: AbortSignal) => Promise<unknown>, reload = true) => {
    if (current.current || !session) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    setError("");
    try {
      await operation(controller.signal);
      if (!controller.signal.aborted && reload) changed();
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(
          isApiError(e, 409)
            ? "This changed. Review the current permission."
            : "The change could not be confirmed. Check status before trying again.",
        );
        refresh();
      }
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy(false);
      }
    }
  };
  return {
    items,
    busy,
    error,
    setError,
    run,
    refresh,
    changed,
    org,
    user,
    session,
    unavailable: query.isError || !session,
  };
}
