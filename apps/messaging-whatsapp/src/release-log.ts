import { fields } from "./incoming";
import type { PersonalWatch } from "./socket";

// The release reports some failures only to its logger: a history it could not download, decrypt or read, a wait for
// history that ran out, a message it could not decrypt. Its log lines carry chat ids, numbers and keys, so nothing is
// written anywhere. This logger only recognises the reviewed sentences of 7.1.0 and passes on a fixed word (ADR-0180).

const ignore = () => {};
type Line = (context?: unknown, message?: unknown) => void;
export interface ReleaseLog {
  level: string;
  trace: Line;
  debug: Line;
  info: Line;
  warn: Line;
  error: Line;
  fatal: Line;
  child(): ReleaseLog;
}
export const silent: ReleaseLog = {
  level: "silent",
  trace: ignore,
  debug: ignore,
  info: ignore,
  warn: ignore,
  error: ignore,
  fatal: ignore,
  child: () => silent,
};
/** The sentences this file depends on. A test checks the pinned release still writes them. */
export const RELEASE_LINES = {
  handling: "error in handling message",
  decrypting: "failed to decrypt message",
  collection: "app-state page failed",
  waited: "Timeout in AwaitingInitialSync",
  // ADR-0193: written by the reviewed patch, with no context.
  retried: "ocw phone retry sent",
  answered: "ocw phone retry answered",
} as const;

/** Why reading a history failed, from the error alone: its code or kind, never its text. */
function failure(error: unknown) {
  let e = fields(error);
  // The release names the address only when a server refused it. A damaged file is an error of its own.
  if (Number(fields(e.output).statusCode) >= 400 && fields(e.data).url) return "failed_http";
  for (let depth = 0; depth < 5 && Object.hasOwn(e, "message"); depth++) {
    if (e.message === "WhatsApp transport refused") return "failed_refused";
    // ADR-0197: the patched release refuses a history past 64 MiB once inflated, before decoding it.
    if (e.ocwHistoryTooLarge === true) return "refused_size";
    if (e.message === "fetch failed" || /^(?:UND_ERR|ECONN|EPIPE|ETIMEDOUT)/.test(String(e.code ?? "")))
      return "failed_network";
    if (!e.cause) break;
    e = fields(e.cause);
  }
  return "failed_content";
}
export function releaseLog(watch: PersonalWatch): ReleaseLog {
  const log: ReleaseLog = {
    ...silent,
    warn(context, message) {
      const line = typeof context === "string" ? context : message;
      if (line === RELEASE_LINES.collection) watch.trace("contacts_failed");
      else if (line === RELEASE_LINES.retried) watch.trace("phone_retry_sent");
      else if (line === RELEASE_LINES.answered) watch.trace("phone_retry_answered");
      else if (typeof line === "string" && line.startsWith(RELEASE_LINES.waited)) watch.trace("no_notice");
    },
    error(context, message) {
      if (message === RELEASE_LINES.decrypting) {
        watch.trace("undecrypted");
        // ADR-0190: by kind only. The member's own phone sends the history and the keys of the synced collections.
        const { messageType, author, isSessionRecordError } = fields(context);
        watch.trace(
          watch.own(author)
            ? "undecrypted_phone"
            : messageType === "skmsg"
              ? "undecrypted_group"
              : "undecrypted_direct",
        );
        if (isSessionRecordError === true) watch.trace("undecrypted_session");
      }
      if (message !== RELEASE_LINES.handling) return;
      const { error, node } = fields(context);
      // The line prints the message unescaped, with a name its sender chose, so its text proves nothing by itself.
      if (typeof node !== "string" || !watch.fromPhone(node)) return;
      watch.trace(failure(error));
      watch.historyLost();
    },
    child: () => log,
  };
  return log;
}
