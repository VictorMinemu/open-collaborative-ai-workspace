import { hasChatSecret, type Message } from "@ocw/contracts";
import { plain } from "./language";
import { intentFor } from "./model";

export type SuggestionTurn = Pick<
  Message,
  | "id"
  | "body"
  | "authorKind"
  | "authorId"
  | "status"
  | "conversationId"
  | "createdAt"
  | "deletedAt"
  | "editedAt"
  | "hasQuote"
  | "quote"
  | "threadId"
  | "attachments"
>;

/** Model output can only start a fresh preview. Never feed it to a pending reply or case decision. */
export function reviewSuggestion(
  messages: readonly SuggestionTurn[],
  user: string,
  agent: string,
  conversation: string,
  now: number,
) {
  const last = messages.at(-1),
    prior = messages.at(-2);
  if (
    !last ||
    !prior ||
    last.authorKind !== "agent" ||
    last.authorId !== agent ||
    prior.authorKind !== "user" ||
    prior.authorId !== user
  )
    return null;
  if (
    [last, prior].some(
      (m) =>
        m.conversationId !== conversation ||
        m.editedAt ||
        m.deletedAt ||
        m.hasQuote ||
        m.quote ||
        m.threadId ||
        m.attachments?.length ||
        !["sent", "completed"].includes(m.status),
    )
  )
    return null;
  const age = now - Date.parse(last.createdAt);
  const priorAge = now - Date.parse(prior.createdAt);
  if (
    !Number.isFinite(age) ||
    age < -30000 ||
    age > 300000 ||
    !Number.isFinite(priorAge) ||
    priorAge < age ||
    priorAge > 300000
  )
    return null;
  const lines = last.body.trim().split(/\r?\n/);
  if (lines.filter((l) => /^(?:Propuesta|Proposal):/iu.test(l)).length !== 1) return null;
  const text = lines
    .at(-1)
    ?.match(/^(?:Propuesta|Proposal):\s+(.{1,900})$/iu)?.[1]
    ?.trim();
  if (!text || hasChatSecret(text) || /[\p{Cc}\p{Cf}]/u.test(text)) return null;
  const intent = intentFor(text, []);
  if (
    !intent &&
    !/^(?:aprende el proceso |learn the process |usa el proceso |use the process |vigila |watch |cada lunes |every monday |de lunes a viernes |every weekday )/.test(
      plain(text),
    )
  )
    return null;
  // The supplier can report a delay while the member is asking a colleague for work.
  // Block a contradictory draft instead of rewriting or sending it on the member's behalf.
  const request = plain(prior.body);
  const stop =
    /\b(?:no (?:le )?(?:avises|mandes|envies|hagas|publiques|pidas|digas|encargues|notifiques)|(?:do not|don't|don’t) (?:send|ask|tell|notify|publish))\b/.test(
      request,
    );
  const conditional =
    /\b(?:solo si|a menos que|siempre que|con la condicion|unicamente si|only if|unless|provided that)\b/.test(
      request,
    );
  const onlyNotice =
    /\b(?:solo informativ[oa]|solo (?:un )?aviso|sin pedirle (?:trabajo|nada)|no le encargues nada|for information only|no action (?:needed|required)|just let .+ know)\b/.test(
      request,
    );
  const asksForWork = /\b(?:(?:necesito|necesitamos|hace falta) que|i need .+ to|could you get .+ to)\b/.test(
    request,
  );
  const clarify =
    stop ||
    conditional ||
    (intent?.kind === "request" && onlyNotice) ||
    (intent?.kind === "notice" && asksForWork && !onlyNotice);
  return { text, id: last.id, clarify };
}
