"use client";
import { EventTypes, topic } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type backgroundKey, clearConversationDetails, type ReadState } from "./background-keys";
import { useTopic } from "./realtime";

const changes = new Set<string>([
  EventTypes.messageUpdated,
  EventTypes.messageDeleted,
  EventTypes.conversationUpdated,
  EventTypes.conversationMemberAdded,
  EventTypes.conversationMemberRemoved,
]);
/** Realtime only invalidates authoritative projections. In particular,
 * a revoked subscription closes the visible view before another read. */
export function useBackgroundLive<T extends { conversationId: string }>(read: {
  key: ReturnType<typeof backgroundKey>;
  viewer: string | undefined;
  state: ReadState<T>;
  retry: () => void;
}) {
  const qc = useQueryClient();
  const [revoked, setRevoked] = useState<string | null>(null);
  const identity = JSON.stringify(read.key);
  const denied = revoked === identity;
  const data =
    read.state.kind === "ready"
      ? read.state.data
      : read.state.kind === "loading"
        ? qc.getQueryData<T>(read.key)
        : undefined;
  const id = denied ? undefined : data?.conversationId;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: read.key, exact: true });
  };
  useTopic(
    id ? topic("conv", id) : null,
    (frame) => {
      if (frame.op === "ev" && changes.has(frame.type)) refresh();
    },
    undefined,
    refresh,
    {
      onRevoked: () => {
        setRevoked(identity);
        if (id && read.viewer) clearConversationDetails(qc, read.viewer, id);
      },
    },
  );
  return denied ? { ...read, state: { kind: "unavailable" as const } } : read;
}
