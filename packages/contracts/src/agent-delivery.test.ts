import { expect, it } from "vitest";
import {
  AgentDelivery,
  type AgentDraftTurn,
  resolveDraftRecipient,
  reviewAgentDraft,
} from "./agent-delivery";

const now = Date.now();
const human: AgentDraftTurn = {
  id: "human",
  threadId: null,
  conversationId: "chat",
  authorKind: "user",
  authorId: "me",
  createdAt: new Date(now).toISOString(),
  body: "Oye, avisa a Nacho de que el material llega el viernes.",
  status: "sent",
  editedAt: null,
};
const agent: AgentDraftTurn = {
  ...human,
  id: "model",
  authorId: "agent",
  authorKind: "agent",
  body: "¿Lo envío así?\nAviso para Nacho: Hola, Nacho. El material llega el viernes.",
};
const review = (output: Partial<AgentDraftTurn> = {}, input: Partial<AgentDraftTurn> = {}) =>
  reviewAgentDraft(
    [
      { ...human, ...input },
      { ...agent, ...output },
    ],
    "me",
    "agent",
    "chat",
    now,
  );
it("preserves the model's actual message, distinguishing a notice from a request", () => {
  expect(review()).toEqual({
    id: "model",
    recipient: "Nacho",
    subject: "Hola, Nacho. El material llega el viernes.",
    kind: "notice",
    clarify: false,
  });
  expect(
    review(
      { body: "Request for Sam Lee: Could you check the quote?" },
      { body: "Ask Sam to check the quote." },
    ),
  ).toMatchObject({ kind: "request", clarify: false, recipient: "Sam Lee" });
  expect(
    review(
      { body: "Pregunta para Nacho: ¿A qué hora llega el material?" },
      { body: "Pregúntale a Nacho a qué hora llega el material" },
    ),
  ).toMatchObject({ kind: "question", clarify: false, recipient: "Nacho" });
  expect(review({ body: "Petición para Nacho: ¿Puedes comprar material?" })?.clarify).toBe(true);
  expect(review({}, { body: "No avises a Nacho todavía" })?.clarify).toBe(true);
  expect(review({}, { body: "Solo si viene Nacho" })?.clarify).toBe(true);
});
it("rejects stale, quoted, ambiguous, unfinished and unrelated turns", () => {
  for (const patch of [
    { authorId: "other" },
    { conversationId: "other" },
    { status: "streaming" as const },
    { hasQuote: true as const },
    { editedAt: human.createdAt },
    { threadId: "t" },
    { body: `${agent.body}\nAviso para Ana: Otra cosa` },
    { body: `Proposal: Tell Ana something\n${agent.body}` },
    { body: `Aviso para Nacho: ${"a".repeat(801)}` },
    { body: "Aviso para Nacho: fact\u202eabc" },
  ])
    expect(review(patch)).toBeNull();
  expect(review({}, { createdAt: new Date(now - 300001).toISOString() })).toBeNull();
});
it("does not guess a recipient from a partial or ambiguous name", () => {
  const people = [
    { displayName: "Nacho Ruiz", userId: "1" },
    { displayName: "Nacho López", userId: "2" },
  ];
  expect(resolveDraftRecipient("nacho lopez", people)).toBe("2");
  expect(resolveDraftRecipient("Nacho", people)).toBeNull();
  expect(resolveDraftRecipient("Nach", people)).toBeNull();
  expect(resolveDraftRecipient("Nacho", people.slice(1))).toBe("2");
});

it("never derives a delivery from a widget or fenced example with a trailing action", () => {
  for (const block of ["\x60\x60\x60ocw-widget\n{}\n\x60\x60\x60", "~~~code\nexample\n~~~"]) {
    expect(review({ body: `${block}\nAviso para Nacho: Hola` })).toBeNull();
  }
});

it("validates literal human edits separately from the immutable agent source", () => {
  const draft = {
    agentId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    recipientId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    kind: "request",
    subject: "Could you check it?",
  };
  const editedSubject = "Hi! 👋\nCould you review it tomorrow?";
  expect(AgentDelivery.parse({ ...draft, editedSubject })).toEqual({ ...draft, editedSubject });
  for (const attempt of [
    "",
    "  \n  ",
    "a".repeat(801),
    "x\u202eabc",
    "a\0b",
    `sk-${"a".repeat(36)}`,
    "\ud800",
    "\u200b",
    "a\rb",
  ]) {
    expect(AgentDelivery.safeParse({ ...draft, editedSubject: attempt }).success).toBe(false);
  }
});
