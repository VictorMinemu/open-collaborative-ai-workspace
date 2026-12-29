"use client";

import {
  type AgentCardStatus,
  inSpanish,
  PERSON_REQUEST_LIMITS,
  type PersonRequestCardView,
  type PersonRequestDecision,
} from "@ocw/contracts";
import { Check, CheckCheck, SendHorizontal } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import { usePersonRequestDecision } from "@/lib/card-queries";
import { checkChatIntent } from "@/lib/secret-preflight";

/**
 * A colleague's message on its owner's card (ADR-0151): what they want and what to do with it. Do it, always do it for
 * this person, no, or answer in one's own words; an answer that waits is sent or discarded. The server decides every act
 * and composes the view, which only the recipient gets. The colleague's text and the agent's answer are untrusted: text
 * nodes, never Markdown or links. The card speaks the language of the message.
 */

type View = PersonRequestCardView;
type Action = PersonRequestDecision["action"];
type Say = (es: string, en: string) => string;

const ACTION = "max-sm:w-full max-lg:h-11";
export const PEOPLE_SETTINGS_HREF = "/settings/people";

const sayFor =
  (view: Pick<View, "text">): Say =>
  (es, en) =>
    inSpanish(view.text) ? es : en;
const firstName = (name: string) => name.trim().split(/\s+/u)[0] || name;

/** What the person did, in one line over their words. */
export function personRequestLead(view: Pick<View, "text" | "kind">): string {
  const say = sayFor(view);
  if (view.kind === "question") return say("Te pregunta", "Asks you");
  if (view.kind === "request") return say("Te pide", "Asks you to do this");
  return say("Te avisa", "Lets you know");
}

export function personRequestPillOf(view: Pick<View, "text" | "phase">): {
  status: AgentCardStatus;
  label: string;
} {
  const say = sayFor(view);
  switch (view.phase) {
    case "queued":
      return { status: "running", label: say("Recibido", "Received") };
    case "waiting":
      return { status: "pending", label: say("Espera tu respuesta", "Waiting for you") };
    case "working":
      return { status: "running", label: say("En ello", "Working on it") };
    case "approval":
      return { status: "pending", label: say("Falta tu permiso", "Needs approval") };
    case "review":
      return { status: "pending", label: say("Revisa la respuesta", "Answer to review") };
    case "answered":
      return { status: "succeeded", label: say("Contestado", "Answered") };
    case "declined":
      return { status: "cancelled", label: say("Has dicho que no", "Declined") };
    case "withdrawn":
      return { status: "cancelled", label: say("Retirado", "Withdrawn") };
    default:
      return { status: "info", label: say("Aviso", "Notice") };
  }
}

/** Why the request is back with its owner, or null. */
export function personRequestReason(view: Pick<View, "text" | "phase" | "hold" | "failure">): string | null {
  const say = sayFor(view);
  if (view.phase === "waiting" && view.hold === "secret")
    return say(
      "La respuesta parecía llevar una clave y no se ha enviado.",
      "The answer looked like it held a password or key, so it was not sent.",
    );
  if (view.phase !== "waiting" || !view.failure) return null;
  switch (view.failure) {
    case "stopped":
      return say("Has parado a tu agente.", "You stopped your agent.");
    case "limit":
      return say("Tu agente ha llegado a su límite de hoy.", "Your agent reached today’s limit.");
    case "unavailable":
      return say("Tu agente no está disponible.", "Your agent is not available.");
    case "needs_person":
      return say("Tu agente necesita que contestes tú.", "Your agent needs you to answer this.");
    default:
      return say("Tu agente no ha podido terminarlo.", "Your agent could not finish this.");
  }
}

/** A refused act in fixed words; the server's own sentence for anything else. */
export function personRequestErrorText(err: unknown, say: Say): string {
  if (!isApiError(err)) return errorMessage(err);
  if (err.isNetwork)
    return say(
      "No hay conexión. Prueba otra vez cuando vuelva.",
      "You’re offline. Try again when you’re back online.",
    );
  switch (err.code) {
    case "request_closed":
      return say("Esta petición ya está cerrada.", "This request is already closed.");
    case "request_working":
      return say("Tu agente está con esto ahora mismo.", "Your agent is working on this now.");
    case "answer_changed":
      return say("La respuesta ha cambiado. Léela otra vez.", "The answer changed. Read it again.");
    case "org_limit":
      return say(
        "Tu organización no permite que los agentes trabajen así en mensajes de otras personas.",
        "Your organization does not let agents work this way on messages from other people.",
      );
    case "run_limit":
      return say(
        "Ya se ha intentado varias veces. Contesta tú.",
        "This was already tried several times. Answer it yourself.",
      );
    case "secret":
      return say("Quita la clave del texto antes de enviarlo.", "Remove the password or key first.");
    default:
      return errorMessage(err);
  }
}

function Quote({ text, testId }: { text: string; testId: string }) {
  return (
    <div data-testid={testId} className="min-w-0 rounded-lg bg-muted/60 px-3 py-2 text-[13.5px] leading-5">
      <UntrustedText text={text} clampLines={8} />
    </div>
  );
}

/** Pure body. `busy` is the act on its way (every act waits while one is); `error` is the last refusal. */
export function PersonRequestBody({
  view,
  busy,
  error,
  onDecide,
  startWriting = false,
}: {
  view: View;
  busy: Action | null;
  error: string | null;
  onDecide: (decision: PersonRequestDecision) => void;
  /** Tests and stories open the answer box at once. */
  startWriting?: boolean;
}) {
  const say = sayFor(view);
  const [writing, setWriting] = useState(startWriting);
  const [text, setText] = useState("");
  const [warning, setWarning] = useState(false);
  const field = useId();
  const name = firstName(view.sender.name);
  const waiting = view.phase === "waiting" || view.phase === "approval";
  const mayWork = view.phase === "waiting" && (view.maximum === "ask" || view.maximum === "always");
  const mayAlways = mayWork && view.maximum === "always" && view.trust !== "always";
  const reason = personRequestReason(view);
  const icon = (action: Action, Icon: typeof Check) => (busy === action ? <Spinner /> : <Icon aria-hidden />);
  const answer = text.trim();

  return (
    <div
      data-testid="person-request"
      data-phase={view.phase}
      data-kind={view.kind}
      className="grid min-w-0 gap-3 px-3.5 pb-3.5"
    >
      <div className="grid min-w-0 gap-1">
        <p className="text-muted-foreground text-xs">{personRequestLead(view)}</p>
        <UntrustedText text={view.text} clampLines={8} className="text-[14.5px] leading-6" />
      </div>
      {reason ? (
        <p data-testid="person-request-reason" className="text-[13px] text-muted-foreground leading-5">
          {reason}
        </p>
      ) : null}
      {view.phase === "approval" ? (
        <p className="text-[13px] text-muted-foreground leading-5">
          {say(
            "Tu agente quiere escribir en un servicio tuyo. Apruébalo o recházalo en su tarjeta.",
            "Your agent wants to write in one of your services. Approve or deny it on its own card.",
          )}
        </p>
      ) : null}
      {view.answer && (view.phase === "answered" || view.phase === "declined") ? (
        <div className="grid min-w-0 gap-1">
          <p className="text-muted-foreground text-xs">
            {view.answeredBy === "agent"
              ? say("Tu agente ha contestado", "Your agent answered")
              : say("Has contestado", "You answered")}
          </p>
          <Quote testId="person-request-answer" text={view.answer} />
        </div>
      ) : null}
      {view.phase === "review" && view.answer ? (
        <>
          <div className="grid min-w-0 gap-1">
            <p className="text-muted-foreground text-xs">
              {view.hold === "private_source"
                ? say(
                    `Usa una cuenta tuya que ${name} no puede ver. ¿Se la envías?`,
                    `It uses an account of yours that ${name} cannot see. Send it?`,
                  )
                : say(`Esto recibiría ${name}`, `This is what ${name} would get`)}
            </p>
            <Quote testId="person-request-answer" text={view.answer} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              data-testid="person-request-send"
              disabled={busy !== null}
              onClick={() => onDecide({ action: "send", text: view.answer ?? "" })}
              className={ACTION}
            >
              {icon("send", SendHorizontal)}
              {say("Enviar", "Send")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-testid="person-request-discard"
              disabled={busy !== null}
              onClick={() => onDecide({ action: "discard" })}
              className={ACTION}
            >
              {busy === "discard" ? <Spinner /> : null}
              {say("Descartar", "Discard")}
            </Button>
          </div>
        </>
      ) : null}
      {waiting && !writing ? (
        <div className="flex flex-wrap items-center gap-2">
          {mayWork ? (
            <Button
              size="sm"
              data-testid="person-request-do"
              disabled={busy !== null}
              onClick={() => onDecide({ action: "do" })}
              className={ACTION}
            >
              {icon("do", Check)}
              {view.kind === "question" ? say("Contéstale", "Answer") : say("Hazlo", "Do it")}
            </Button>
          ) : null}
          {mayAlways ? (
            <Button
              size="sm"
              variant="outline"
              data-testid="person-request-always"
              disabled={busy !== null}
              onClick={() => onDecide({ action: "always" })}
              className={ACTION}
            >
              {icon("always", CheckCheck)}
              {say(`Siempre para ${name}`, `Always for ${name}`)}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={mayWork ? "ghost" : "default"}
            data-testid="person-request-write"
            disabled={busy !== null}
            onClick={() => setWriting(true)}
            className={ACTION}
          >
            {say("Contestar yo", "Answer myself")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-testid="person-request-decline"
            disabled={busy !== null}
            onClick={() => onDecide({ action: "decline" })}
            className={ACTION}
          >
            {busy === "decline" ? <Spinner /> : null}
            {say("No", "No")}
          </Button>
        </div>
      ) : null}
      {waiting && writing ? (
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!answer || busy) return;
            if (!checkChatIntent(answer)) return setWarning(true);
            onDecide({ action: "answer", text: answer });
          }}
        >
          <label htmlFor={field} className="text-muted-foreground text-xs">
            {say(`Tu respuesta a ${name}`, `Your answer to ${name}`)}
          </label>
          <Textarea
            id={field}
            autoFocus
            data-testid="person-request-text"
            value={text}
            maxLength={PERSON_REQUEST_LIMITS.answerChars}
            rows={3}
            onChange={(e) => {
              setText(e.target.value);
              setWarning(false);
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              data-testid="person-request-answer-send"
              disabled={!answer || busy !== null}
              className={ACTION}
            >
              {icon("answer", SendHorizontal)}
              {say("Enviar", "Send")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => setWriting(false)}
              className={ACTION}
            >
              {say("Volver", "Back")}
            </Button>
          </div>
        </form>
      ) : null}
      {error || warning ? (
        <p data-testid="person-request-error" role="alert" className="text-destructive text-xs">
          {warning
            ? say("Quita la clave del texto antes de enviarlo.", "Remove the password or key first.")
            : error}
        </p>
      ) : null}
      {view.trust === "always" && view.maximum === "always" ? (
        <p data-testid="person-request-trust" className="text-muted-foreground text-xs">
          {say(`Tu agente hace lo que pide ${name} sin preguntarte. `, `Your agent does what ${name} asks. `)}
          <Link
            href={PEOPLE_SETTINGS_HREF}
            className="text-primary underline underline-offset-4 max-lg:inline-flex max-lg:min-h-11 max-lg:items-center"
          >
            {say("Cambiar", "Change")}
          </Link>
        </p>
      ) : null}
    </div>
  );
}

/** The wired card. Not optimistic: the server's view replaces the card's after every act, refused or not. */
export function PersonRequestCard({ messageId, view }: { messageId: string; view: View }) {
  const decide = usePersonRequestDecision(messageId, view.requestId);
  const say = sayFor(view);
  return (
    <PersonRequestBody
      // A new state closes an open answer box.
      key={view.phase}
      view={view}
      busy={decide.isPending ? (decide.variables?.action ?? null) : null}
      error={decide.error ? personRequestErrorText(decide.error, say) : null}
      onDecide={(d) => decide.mutate(d)}
    />
  );
}
