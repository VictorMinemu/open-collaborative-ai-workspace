import { type AgentCardField, inSpanish, PULSE_DAYS_ES, PulsePlan, pulsePlanWhen } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { updatePlatformCard } from "../chat";
import { ownRecentWords } from "../memory-growth";
import type { BackgroundDeps } from "./access";
import { localDay } from "./pulse-plan";
import type { PulsePerson } from "./pulse-wakes";

/**
 * ADR-0198: the standing card of the chat of Pulse, in fixed words of the platform: what it reads, when it writes and
 * how to change it. It follows every decision, so it never says something that is no longer true.
 */

const DAY_MS = 86_400_000;

/** The language of the person's own last words to this agent. */
export async function spanish(tx: Tx, person: PulsePerson, agentId: string, now: Date): Promise<boolean> {
  const [last] = await ownRecentWords(tx, {
    userId: person.userId,
    agentId,
    since: new Date(now.getTime() - 30 * DAY_MS),
    limit: 1,
    maxChars: 1_000,
  });
  return inSpanish(last?.text ?? "");
}

function whenEs(p: PulsePlan): string {
  const week = [...p.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  const days =
    week.length === 7
      ? "Todos los días"
      : week.join() === "1,2,3,4,5"
        ? "De lunes a viernes"
        : week.map((day) => PULSE_DAYS_ES[day]).join(", ");
  const next = p.end < p.start ? " del día siguiente" : "";
  const messages = p.messagesPerDay === 1 ? "1 mensaje" : `${p.messagesPerDay} mensajes`;
  return `${days}, ${p.start}–${p.end}${next} (${p.timeZone}), como mucho ${messages} al día`;
}

/** What it says now. A pause that is over is not one. */
function fieldsOf(person: PulsePerson, es: boolean, now: Date): AgentCardField[] {
  const plan = PulsePlan.parse(person.plan);
  const paused = person.pausedUntil && localDay(plan, now) < person.pausedUntil ? person.pausedUntil : null;
  const when = es ? whenEs(plan) : pulsePlanWhen(plan);
  return [
    {
      label: es ? "Escribe" : "Writes",
      value:
        person.state === "off"
          ? es
            ? "Apagado hasta que lo enciendas"
            : "Off until you turn it on"
          : paused
            ? es
              ? `En pausa hasta el ${paused}. Después: ${when}`
              : `Paused until ${paused}. Then: ${when}`
            : when,
    },
    {
      label: es ? "Mira" : "Looks at",
      value: es
        ? "Lo que tú ya ves en Tandem y tus chats privados conmigo. De un mensaje nuevo, un modelo pequeño lee solo el principio para saber si corre prisa"
        : "What you already see in Tandem and your private chats with me. A small model reads only how a new message begins, to know if it is urgent",
    },
    {
      label: es ? "Para cambiarlo" : "To change it",
      value: es
        ? "Dímelo aquí, o abre Pulse en la lista de tu agente"
        : "Tell me here, or open Pulse in your agent's list",
    },
  ];
}

export async function pulseCard(tx: Tx, person: PulsePerson, agentId: string, now: Date) {
  const es = await spanish(tx, person, agentId, now);
  return {
    summary: es
      ? "Aquí te escribo cuando algo de tu trabajo merece que lo sepas. Si quieres más, menos o nada, dímelo."
      : "I write here when something about your work is worth telling you. Want more, less or nothing? Just say so.",
    fields: fieldsOf(person, es, now),
  };
}

/** After a decision: the card they already have says what is true from now on. */
export async function showPulseCard(tx: Tx, deps: BackgroundDeps, person: PulsePerson, now: Date) {
  if (!person.cardMessageId || !person.agentId) return;
  const { fields } = await pulseCard(tx, person, person.agentId, now);
  await updatePlatformCard(tx, deps.core, { messageId: person.cardMessageId, fields });
}
