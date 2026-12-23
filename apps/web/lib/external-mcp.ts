"use client";

import {
  type ExternalMcpScope,
  Id,
  McpAccess,
  McpBeginResponse,
  type McpConsent,
  type McpLinkStart,
  type McpPolicyUpdate,
  McpSettings,
  type OcwMcpScope,
  Ok,
} from "@ocw/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { privateRequest } from "./private-actions";

export const mcpOperationLabels: Record<OcwMcpScope, string> = {
  "identity:read": "Identify the acting member",
  "search:read": "Search workspace content",
  "chat:read": "Read conversations",
  "chat:post": "Post messages",
  "agent:ask": "Ask an agent",
  "tasks:read": "Read tasks",
  "tasks:stop": "Stop a task",
  "memory:read": "Read memory",
  "memory:propose": "Propose memory changes",
  "files:read": "Read files",
  "connectors:connect": "Connect services",
  "connectors:manage": "Manage who uses them",
};

export const changesWorkspace = new Set<ExternalMcpScope>([
  "agent:ask",
  "chat:post",
  "tasks:stop",
  "memory:propose",
]);
const settingsPath = "/api/v1/settings/external-mcp";
export const readSettings = (signal: AbortSignal) =>
  privateRequest(settingsPath, McpSettings, { method: "GET", signal });
export const writeSettings = (body: McpPolicyUpdate, proof: string, signal: AbortSignal) =>
  privateRequest(settingsPath, McpSettings, { method: "PUT", body, proof, signal });

/** A private view lives only in a session-keyed component. Cancel older reads
 * before publishing a confirmed change. No query cache and no queued writes. */
export function usePrivateView<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [view, setView] = useState<T>();
  const [problem, setProblem] = useState("");
  const controller = useRef<AbortController | null>(null);
  const publish = useCallback((value: T) => {
    controller.current?.abort();
    setProblem("");
    setView(value);
  }, []);
  const refresh = useCallback(() => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    void read(request.signal).then(
      (value) => {
        if (!request.signal.aborted) publish(value);
      },
      () => {
        if (!request.signal.aborted) setProblem("Could not refresh access. Try again.");
      },
    );
  }, [read, publish]);
  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) refresh();
    };
    refresh();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    return () => {
      controller.current?.abort();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
    };
  }, [refresh]);
  return { view, problem, setProblem, publish, refresh };
}

const path = "/api/v1/me/external-mcp";
export const readClientAccess = (signal: AbortSignal) =>
  privateRequest(path, McpAccess, { method: "GET", signal });
export const beginExternalLink = (body: McpLinkStart, signal: AbortSignal) =>
  privateRequest(`${path}/link`, McpBeginResponse, { body, signal });
export const consentToExternal = (body: McpConsent, proof: string, signal: AbortSignal) =>
  privateRequest(`${path}/consent`, Ok, { body, proof, signal });
export const stopExternal = (kind: "pending" | "grants", id: string, signal: AbortSignal) =>
  privateRequest(`${path}/${kind}/${Id.parse(id)}`, Ok, { method: "DELETE", signal });

/** A fixed authorization endpoint returned by the private API must stay
 * inside the issuer the person just reviewed. Never follow arbitrary URLs. */
export function isReviewedReturn(issuer: string, target: string) {
  const url = URL.parse(target);
  return (
    !!url &&
    url.protocol === "https:" &&
    url.href === target &&
    target.startsWith(`${issuer}/`) &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}
