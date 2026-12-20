import { type ChannelList, type ChannelSummary, EventTypes, Id } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import type { QueryClient } from "@tanstack/react-query";
import { type createDockContext, forgetChannelLabels } from "./ask-context-store";
import { boardKeys } from "./board-queries";
import { chatKeys, invalidateQuotes, removeRevokedChannel } from "./chat-queries";

/** The person's stream stays subscribed after navigation and with the phone drawer closed. */
export function onChannelMembership(
  qc: QueryClient,
  draft: ReturnType<typeof createDockContext>,
  viewerId: string,
  frame: TopicFrame,
) {
  if (
    frame.op !== "ev" ||
    frame.type !== EventTypes.conversationMemberRemoved ||
    frame.topic !== `user:${viewerId}`
  )
    return;
  const data = frame.data;
  if (!data || typeof data !== "object" || !("conversationId" in data)) return;
  const parsed = Id.safeParse(data.conversationId);
  if (!parsed.success) return;
  const id = parsed.data;
  const key = chatKeys.channel(id);
  const channel =
    qc.getQueryData<ChannelList>(chatKeys.channels)?.channels.find((item) => item.id === id) ??
    qc.getQueryData<ChannelSummary>(key);
  if (channel?.visibility === "public") return;
  forgetChannelLabels(draft, id);
  // A mounted pane starts its conversation stream only after the first
  // message page and (for boards) the snapshot have settled. Before then
  // there is no stream to revoke and stale requests must be cancelled here.
  const board = channel?.layout === "board" ? qc.getQueryState(boardKeys.board(id)) : null;
  if (
    channel &&
    qc.getQueryData(chatKeys.messages(id)) !== undefined &&
    (board === null || board?.data !== undefined || board?.status === "error") &&
    qc.getQueryCache().find({ queryKey: key, exact: true })?.getObserversCount()
  ) {
    // The live pane distinguishes voluntary leave from lost access.
    invalidateQuotes(qc, id, undefined, true);
    return;
  }
  removeRevokedChannel(qc, id);
}
