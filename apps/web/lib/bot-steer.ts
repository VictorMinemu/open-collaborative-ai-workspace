import { BOT_STEER_REFUSAL_TEXT, type BotQueueState, type MessageBotQueue } from "@ocw/contracts";

export const STEER_CONFIRM_KEY = "ocw.steer.confirm";
export const CONTEXT_WAITS = "Files and context wait for their own turn";
export const QUEUED_SHOWN = 3;
export function skipSteerConfirm() {
  try {
    return window.localStorage.getItem(STEER_CONFIRM_KEY) === "skip";
  } catch {
    return false;
  }
}
export function rememberSteerConfirm() {
  try {
    window.localStorage.setItem(STEER_CONFIRM_KEY, "skip");
  } catch {
    /* Confirm every time when storage is unavailable. */
  }
}
export function composerMode({ running, queueCount }: { running: boolean; queueCount: number }) {
  return running || queueCount > 0 ? "queue" : "send";
}
export function steerKeyAction(mode: "queue" | "send", steerable: boolean) {
  return mode === "send" ? null : steerable ? "steer" : "run_next";
}
// The typing frame can arrive before the HTTP queue refresh. The API rechecks on every steer.
export function botQueueActions(
  view: { running: boolean; steerable: boolean } | undefined,
  queueCount: number,
  typing: boolean,
) {
  const running = !!view?.running || typing;
  const mode = composerMode({ running, queueCount });
  const canSteer = !!view?.steerable && running;
  return { running, mode, canSteer, shortcut: steerKeyAction(mode, canSteer) } as const;
}
export function queueRefusalText(
  action: "remove" | "run-next" | "steer",
  code: keyof typeof BOT_STEER_REFUSAL_TEXT,
) {
  if (action !== "steer" && code === "not_queued") return "Couldn't remove it from the queue. Try again.";
  return BOT_STEER_REFUSAL_TEXT[code];
}
export const silentBotSteerFailure = (code: string) => code === "not_running";
export const liveQueueState = (state?: BotQueueState) => state === "queued" || state === "steering";
export function queueChipText(item: Pick<MessageBotQueue, "state" | "position">, count: number) {
  switch (item.state) {
    case "queued":
      return count > 1 ? `Queued · ${item.position} of ${count}` : "Queued · runs after the current answer";
    case "steering":
      return "Steering…";
    case "steered":
      return "Steered into the answer";
    case "removed":
      return "Not sent to the agent";
    case "expired":
      return "Not sent · expired";
    case "dispatched":
      return null;
  }
}
export function steerAvailabilityOf(item: MessageBotQueue, steerable: boolean) {
  if (item.state !== "queued") return null;
  if (item.hasContext) return "wait";
  return steerable ? "steer" : item.position > 1 ? "run_next" : null;
}
interface OrderedMessage {
  seq: number;
  shownAfterSeq?: number | undefined;
  botQueue?: Pick<MessageBotQueue, "state" | "position"> | undefined;
}
/** Sequence numbers keep their original read-cursor semantics. Only the visual order moves. */
export function botChatDisplayOrder<T extends OrderedMessage>(messages: readonly T[]) {
  return messages.toSorted((a, b) => {
    const qa = liveQueueState(a.botQueue?.state),
      qb = liveQueueState(b.botQueue?.state);
    if (qa !== qb) return qa ? 1 : -1;
    if (qa && qb) return (a.botQueue?.position ?? 0) - (b.botQueue?.position ?? 0) || a.seq - b.seq;
    return (
      (a.shownAfterSeq ?? a.seq) - (b.shownAfterSeq ?? b.seq) ||
      // Consecutive silent turns have one anchor. Their stored positions follow dispatch, including Run next.
      (a.shownAfterSeq === undefined ? 0 : (a.botQueue?.position ?? 1)) -
        (b.shownAfterSeq === undefined ? 0 : (b.botQueue?.position ?? 1)) ||
      a.seq - b.seq
    );
  });
}
