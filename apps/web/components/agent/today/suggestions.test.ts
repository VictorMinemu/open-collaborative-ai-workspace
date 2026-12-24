import { expect, it } from "vitest";
import { reviewSuggestion, type SuggestionTurn } from "./suggestions";

const original: SuggestionTurn = {
  id: "human",
  threadId: null,
  conversationId: "room",
  authorKind: "user",
  authorId: "me",
  createdAt: new Date().toISOString(),
  body: "Necesitamos que Nacho revise la entrega",
  status: "sent",
  editedAt: null,
};
const suggestion: SuggestionTurn = {
  ...original,
  id: "agent",
  authorKind: "agent",
  authorId: "nova",
  body: "¿Lo revisamos?\nPropuesta: Pídele a Nacho que revise la entrega",
};
const read = (tail: SuggestionTurn, first = original) =>
  reviewSuggestion([first, tail], "me", "nova", "room", Date.now());
it("accepts a draft from the current agent only after the current person's message", () => {
  expect(read(suggestion)?.text).toBe("Pídele a Nacho que revise la entrega");
  expect(read({ ...suggestion, body: "Proposal: Ask Mia to check the package" })?.text).toBe(
    "Ask Mia to check the package",
  );
  for (const patch of [
    { authorId: "other" },
    { authorKind: "user" as const },
    { status: "streaming" as const },
    { editedAt: original.createdAt },
    { deletedAt: original.createdAt },
    { conversationId: "elsewhere" },
    { createdAt: "2020-01-01T00:00:00Z" },
  ])
    expect(read({ ...suggestion, ...patch })).toBeNull();
  expect(read(suggestion, { ...original, authorId: "other" })).toBeNull();
});
it("ignores quoted, mixed, multiple and privileged outcomes", () => {
  for (const body of [
    "Propuesta: Confirmo",
    "Propuesta: aprueba el cambio",
    "Propuesta: crea mi agente",
    "> Propuesta: Avisa a Ana de que llegó",
    "Propuesta: Pídele a Nacho que revise\nPropuesta: Avisa a Ana del envío",
    "Propuesta: Avisa a Ana del envío\nHecho.",
  ])
    expect(read({ ...suggestion, body })).toBeNull();
});

it("never turns a negation, a condition or a stale human turn into permission to send", () => {
  for (const body of [
    "No le pidas nada a Nacho",
    "Pídeselo solo si el proveedor acepta",
    "Only if the supplier agrees",
    "Don't ask Nacho yet",
  ]) {
    expect(read(suggestion, { ...original, body })?.clarify).toBe(true);
  }
  expect(read(suggestion, { ...original, createdAt: "2020-01-01T00:00:00Z" })).toBeNull();
});

it.each([
  "Propuesta: Pídele a Víctor que revise el pedido y me proponga dos alternativas",
  "Propuesta: Avisa a Ana de que la reunión se adelanta a las cuatro",
  "Proposal: Ask Sam to double-check the quote before I reply to the client",
  "Propuesta: Quiero vacaciones del 2027-02-08 al 2027-02-12",
  "Propuesta: Configura 24 días de vacaciones",
  "Propuesta: Aprende el proceso de apertura de tienda: revisa la alarma y luego comprobamos la caja.",
])("offers the final draft for review without changing its facts: %s", (body) => {
  expect(read({ ...suggestion, body })?.text).toBe(body.slice(body.indexOf(": ") + 2));
});

it("stops a model from silently mixing the source's notice and the member's request", () => {
  const prior = {
    ...original,
    body: "El proveedor me acaba de avisar. Necesito que Víctor compare dos opciones.",
  };
  expect(
    read({ ...suggestion, body: "Propuesta: Avisa a Víctor de que necesita comparar dos opciones" }, prior)
      ?.clarify,
  ).toBe(true);
  expect(
    read({ ...suggestion, body: "Propuesta: Pídele a Víctor que compare dos opciones" }, prior)?.clarify,
  ).toBe(false);
  expect(read(suggestion, { ...original, body: "Solo informativo, no le encargues nada." })?.clarify).toBe(
    true,
  );
  expect(read(suggestion, { ...original, body: "No avises a Nacho ni mandes nada." })?.clarify).toBe(true);
  expect(
    read(
      { ...suggestion, body: "Proposal: Ask Sam to handle it" },
      { ...original, body: "For information only. No action needed." },
    )?.clarify,
  ).toBe(true);
});

it.each([
  "Aprende el flujo de alta: pide a Sistemas que prepare un equipo",
  "Inicia el flujo de alta para REF-125",
  "Prepara mis encargos con IA",
  "Revisa el flujo REF-125",
  "Mis pendientes",
  "Review pending leave",
  "Simula el flujo de alta",
])("accepts a bounded review of %s", (text) => {
  expect(read({ ...suggestion, body: `Propuesta: ${text}` })?.text).toBe(text);
});
it("does not interpret multiple proposals or a message as a privileged action", () => {
  for (const text of [
    "Propuesta: Confirma la entrega",
    "Aviso para Nacho: hola\nPropuesta: Mis pendientes",
    "Propuesta: Aprueba las vacaciones de Ana",
    "Propuesta: Cancela el flujo REF-125",
  ])
    expect(read({ ...suggestion, body: text })).toBeNull();
});

it("preserves workflow audience conditions for review while blocking changed conditions", () => {
  const human = { ...original, body: "Aprende el flujo de alta, pide equipo solo si es interno" };
  const candidate = (when: string) =>
    read(
      {
        ...suggestion,
        body: `Propuesta: Aprende el flujo de alta: pide a Sistemas que prepare un equipo ${when}`,
      },
      human,
    );
  expect(candidate("solo si es interno")?.clarify).toBe(false);
  expect(candidate("solo si es externo")?.clarify).toBe(true);
  expect(candidate("")?.clarify).toBe(true);
});
it("rejects unfilled placeholders before preview", () => {
  expect(
    read({
      ...suggestion,
      body: "Propuesta: Aprende el flujo de alta: pide a [equipo] que compre un equipo",
    }),
  ).toBeNull();
});
