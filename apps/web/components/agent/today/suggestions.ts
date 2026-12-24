import {
  type AgentDraftTurn,
  draftLabel,
  hasChatSecret,
  needsDraftClarification,
  reviewedPair,
} from "@ocw/contracts";
import { plain } from "./language";
import { intentFor } from "./model";

export type SuggestionTurn = AgentDraftTurn;

// These proposals can start a review only. Decisions and confirmations must come from the person.
function reviewable(text: string) {
  const s = plain(text);
  return (
    /^(?:aprende el proceso |learn the process |usa el proceso |use the process |vigila |watch |cada lunes |every monday |cada dia laborable |de lunes a viernes |every weekday |aprende el flujo de |inicia el flujo de |simula el flujo de |revisa el flujo |(?:learn|start|simulate|review) (?:the )?workflow )/.test(
      s,
    ) ||
    /^(?:mis pendientes|catch me up|historial|show my history|mis flujos|my workflows|mis procesos|show my processes|mis vacaciones|my vacation balance|revisa las vacaciones pendientes|review pending leave|prepara mis encargos(?: con ia)?|prepare incoming requests(?: with ai)?)$/.test(
      s,
    )
  );
}
export function reviewSuggestion(
  messages: readonly SuggestionTurn[],
  user: string,
  agent: string,
  conversation: string,
  now: number,
) {
  const pair = reviewedPair(messages, user, agent, conversation, now);
  if (!pair) return null;
  const { last, prior } = pair;
  const lines = last.body.trim().split(/\r?\n/);
  if (lines.filter((l) => draftLabel.test(l.trim())).length !== 1) return null;
  const text = lines
    .at(-1)
    ?.match(/^(?:Propuesta|Proposal):\s+(.{1,900})$/iu)?.[1]
    ?.trim();
  if (!text || /\[[^\]]+\]/u.test(text) || hasChatSecret(text) || /[\p{Cc}\p{Cf}]/u.test(text)) return null;
  const intent = intentFor(text, []);
  if (!intent && !reviewable(text)) return null;
  // A condition in a workflow definition is reviewed data, never an authorization.
  // Keep every non-workflow condition subject to the usual clarification check.
  let source = prior.body;
  if (/^(?:aprende el flujo de |learn (?:the )?workflow )/.test(plain(text))) {
    const audience = /\b(?:solo si es (?:intern[oa]|extern[oa])|only if (?:internal|external))\b/gu;
    const original = plain(source).match(audience) ?? [];
    const proposed = plain(text).match(audience) ?? [];
    if (original.length === proposed.length && original.every((term, i) => term === proposed[i]))
      source = plain(source).replace(audience, " ");
  }
  return {
    text,
    id: last.id,
    clarify: needsDraftClarification(source, intent?.kind === "vacation" ? undefined : intent?.kind),
  };
}
