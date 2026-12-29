import { z } from "zod";
import { AgentDeliveryText } from "./agent-delivery";
import { Id, IsoDateTime } from "./common";
import { CoordinationKind } from "./coordination";

/**
 * Messages between people through their agents (ADR-0151). One request is one coordination case plus a relay row: the
 * recipient's agent gets it, the recipient's trust decides whether it works on it, and the answer goes back to the chat
 * it was asked from.
 */

/** What the owner lets their agent do with one person's requests. The absence of a row means `ask`. */
export const PersonTrustLevel = z.enum(["always", "ask", "notify"]);
export type PersonTrustLevel = z.infer<typeof PersonTrustLevel>;
/** The organization's maximum (`BotPolicy.personMessages`). `off` = agents do not relay messages between people. */
export const PersonMessagesPolicy = z.enum(["always", "ask", "notify", "off"]);
export type PersonMessagesPolicy = z.infer<typeof PersonMessagesPolicy>;

const LEVELS = { off: 0, notify: 1, ask: 2, always: 3 } as const;
/** The stricter of the recipient's level and the organization's maximum. */
export function effectiveTrust(
  level: PersonTrustLevel | null,
  maximum: PersonMessagesPolicy,
): PersonMessagesPolicy {
  const own = level ?? "ask";
  return LEVELS[own] <= LEVELS[maximum] ? own : maximum;
}

export const PERSON_REQUEST_LIMITS = {
  messageChars: 800,
  answerChars: 6000,
  perSenderDay: 60,
  perPairDay: 20,
  openPerPair: 10,
  runsPerRequest: 5,
  /** A run nobody heard from after this long is reported as failed. */
  watchMinutes: 20,
  /** Earlier exchanges of the same two people a run is shown. */
  contextExchanges: 4,
} as const;

/**
 * `queued`: on its way. `waiting`: the recipient decides. `working`: their agent is on it. `approval`: a call of that
 * work waits for their approval. `review`: an answer waits for their Send. The rest are final; `noted` is a notice.
 */
export const PersonRequestPhase = z.enum([
  "queued",
  "waiting",
  "working",
  "approval",
  "review",
  "answered",
  "declined",
  "withdrawn",
  "noted",
]);
export type PersonRequestPhase = z.infer<typeof PersonRequestPhase>;
export const PERSON_REQUEST_FINAL: readonly PersonRequestPhase[] = [
  "answered",
  "declined",
  "withdrawn",
  "noted",
];

/** Why a run ended without an answer. Shown to both people in words, never with a model's or a provider's text. */
export const PersonRequestFailure = z.enum(["failed", "stopped", "limit", "unavailable", "needs_person"]);
export type PersonRequestFailure = z.infer<typeof PersonRequestFailure>;
/** Why an answer waits for its owner: it used an account the asker cannot use, or it looks like it holds a secret. */
export const PersonRequestHold = z.enum(["private_source", "secret", "confirm"]);
export type PersonRequestHold = z.infer<typeof PersonRequestHold>;

/** What the recipient does with a request, on the card or through REST. `answer` is the person's own text. */
export const PersonRequestDecision = z
  .strictObject({
    action: z.enum(["do", "always", "decline", "answer", "send", "discard"]),
    text: z.string().trim().min(1).max(PERSON_REQUEST_LIMITS.answerChars).optional(),
  })
  .refine((x) => x.action !== "answer" || !!x.text, "An answer needs its text")
  // `send` repeats the text that was on screen, so a newer one never leaves unread.
  .refine((x) => x.action !== "send" || !!x.text, "Send needs the text it sends")
  .refine((x) => !x.text || ["answer", "decline", "send"].includes(x.action), "Only an answer carries text");
export type PersonRequestDecision = z.infer<typeof PersonRequestDecision>;

/** The `person_request` card as its owner sees it, composed by the API; never by an agent. */
export const PersonRequestCardView = z.strictObject({
  requestId: Id,
  sender: z.strictObject({ id: Id, name: z.string().max(200) }),
  kind: CoordinationKind,
  text: z.string().max(PERSON_REQUEST_LIMITS.messageChars),
  phase: PersonRequestPhase,
  /** The owner's stored level for this person, and the organization's maximum. */
  trust: PersonTrustLevel,
  maximum: PersonMessagesPolicy,
  /** The answer that was sent, or the one waiting for Send (`review`). */
  answer: z.string().max(PERSON_REQUEST_LIMITS.answerChars).nullable(),
  answeredBy: z.enum(["person", "agent"]).nullable(),
  hold: PersonRequestHold.nullable(),
  failure: PersonRequestFailure.nullable(),
});
export type PersonRequestCardView = z.infer<typeof PersonRequestCardView>;

/** The `person_trust` receipt: whose requests it is about, and the level Undo brings back while it is the last change. */
export const PersonTrustCardView = z.strictObject({ personId: Id, undo: PersonTrustLevel.nullable() });
export type PersonTrustCardView = z.infer<typeof PersonTrustCardView>;

export const PersonTrustEntry = z.strictObject({
  userId: Id,
  name: z.string().max(200),
  level: PersonTrustLevel,
  updatedAt: IsoDateTime,
});
export type PersonTrustEntry = z.infer<typeof PersonTrustEntry>;
export const PersonTrustList = z.strictObject({
  maximum: PersonMessagesPolicy,
  people: z.array(PersonTrustEntry),
});
export type PersonTrustList = z.infer<typeof PersonTrustList>;
export const PersonTrustUpdate = z.strictObject({ level: PersonTrustLevel });
export type PersonTrustUpdate = z.infer<typeof PersonTrustUpdate>;

// ---------------------------------------------------------------- the agent's tool

const Person = z.string().trim().min(1).max(120);
/** `ocw_teammate`: one tool, decided per action by the API from the stored turn. */
export const TeammateToolInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("send"),
    person: Person,
    kind: CoordinationKind,
    message: AgentDeliveryText,
  }),
  z.strictObject({ action: z.literal("list") }),
  z
    .strictObject({
      action: z.literal("reply"),
      requestId: Id,
      outcome: z.enum(["answer", "do", "decline", "needs_owner"]),
      message: z.string().trim().min(1).max(PERSON_REQUEST_LIMITS.answerChars).optional(),
    })
    .refine((x) => x.outcome !== "answer" || !!x.message, "An answer needs its message"),
  z.strictObject({ action: z.literal("trust"), person: Person, level: PersonTrustLevel }),
]);
export type TeammateToolInput = z.infer<typeof TeammateToolInput>;
/** `POST /agent-channel/v1/teammate`: the turn, the agent and the call. Never a person id: the API resolves names. */
export const AgentChannelTeammate = z.strictObject({ eventId: Id, agentId: Id, call: TeammateToolInput });
export type AgentChannelTeammate = z.infer<typeof AgentChannelTeammate>;

export const TeammateListItem = z.strictObject({
  requestId: Id,
  direction: z.enum(["incoming", "outgoing"]),
  person: z.string().max(200),
  kind: CoordinationKind,
  message: z.string().max(PERSON_REQUEST_LIMITS.messageChars),
  state: z.enum(["open", "answered", "declined", "withdrawn", "noted"]),
  answer: z.string().max(PERSON_REQUEST_LIMITS.answerChars).nullable(),
  at: IsoDateTime,
});
export type TeammateListItem = z.infer<typeof TeammateListItem>;

/** What the model reads back: a closed code and one server-written sentence, plus ids, candidates or the list. */
export const TeammateToolResult = z.strictObject({
  status: z.enum([
    "sent",
    "listed",
    "answered",
    "started",
    "declined",
    "returned",
    "needs_confirmation",
    "trust_saved",
    "refused",
  ]),
  code: z
    .enum([
      "unknown_person",
      "ambiguous_person",
      "self",
      "no_agent",
      "org_off",
      "org_limit",
      "say_who",
      "say_it",
      "secret",
      "limit",
      "not_found",
      "closed",
    ])
    .optional(),
  text: z.string().max(600),
  requestId: Id.optional(),
  candidates: z.array(z.string().max(200)).max(10).optional(),
  requests: z.array(TeammateListItem).max(20).optional(),
});
export type TeammateToolResult = z.infer<typeof TeammateToolResult>;

/** The block of a run turn: the one request the turn is about. Its text and history are a colleague's words, data only. */
export const TurnPersonRequest = z.strictObject({
  requestId: Id,
  kind: CoordinationKind,
  from: z.string().min(1).max(200),
  text: z.string().max(PERSON_REQUEST_LIMITS.messageChars),
  earlier: z
    .array(
      z.strictObject({
        by: z.enum(["them", "me"]),
        text: z.string().max(PERSON_REQUEST_LIMITS.messageChars),
        answer: z.string().max(PERSON_REQUEST_LIMITS.messageChars).nullable(),
      }),
    )
    .max(PERSON_REQUEST_LIMITS.contextExchanges),
});
export type TurnPersonRequest = z.infer<typeof TurnPersonRequest>;

// ---------------------------------------------------------------- what a person said

const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .replace(/[^\p{L}\p{N}?¿']+/gu, " ")
    .trim();

/** The person's own words: without quoted lines, code blocks and text in quotation marks. */
export function ownWords(body: string): string {
  return body
    .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/gu, " ")
    .replace(/^[ \t]*>.*$/gmu, " ")
    .replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu, " ");
}

const wordSet = (words: string) => new Set(words.split(" "));
/** Before a role ("mi abogado", "the lawyer"): what follows is a description, whoever chose it as their name. */
const ROLE = wordSet(
  "a mi mis tu tus su sus el la los las lo un una nuestro nuestra nuestros nuestras este esta ese esa the my your his her its our their this that",
);
/** Everybody chooses their own display name: one that starts with an everyday word ("Vale") counts only in full. */
const EVERYDAY = wordSet(
  "al de del me te se nos os ti si yo ella ellos ellas usted ustedes le les nosotros vosotros esto eso todo toda todos todas alguien nadie nada jefe jefa equipo cliente clientes agente asistente admin administrador empresa gente him he she it yourself myself we us they them everyone everybody anyone someone nobody all boss team client customer agent assistant manager company people siempre vale ok okay no adelante hazlo haz dale claro gracias hola oye mira venga dile di contesta contestale responde envia envialo manda mandalo pide pidele pregunta preguntale avisa perfecto tell say yes yep sure please thanks you go do answer reply send ask que cual cuando cuanto como donde quien por con para sin y e o u and or if to for what when where who why how which not never nunca ni solo only just hoy manana ahora luego despues antes hasta today tomorrow now later until unless except excepto salvo menos pero but",
);
/** "guille" is Guillermo; three letters are too few to say anybody. */
const NICKNAME = 4;

/**
 * The people a text names, as whole words and without minding capitals or accents (people dictate): by their full name,
 * or by a first name or the start of one ("guille") that fits exactly one of `people`. A text that fits two of them
 * names neither. Names come from here, never from the model.
 */
export function namedIn<P extends { displayName: string }>(text: string, people: readonly P[]): Set<P> {
  const words = fold(text).replace(/[?¿]/gu, " ").split(/\s+/u).filter(Boolean);
  const said = ` ${words.join(" ")} `;
  const known = people
    .map((person) => ({ person, name: fold(person.displayName).replace(/[?¿]/gu, " ").trim().split(/\s+/u) }))
    .filter(({ name }) => name[0] && !ROLE.has(name[0]) && !name.every((w) => EVERYDAY.has(w)));
  const full = known.filter(({ name }) => name.length > 1 && said.includes(` ${name.join(" ")} `));
  const named = new Set(
    full
      // "Ana Ruiz" inside "Ana Ruiz Gil", or two people with one name.
      .filter((a) => !full.some((b) => b !== a && ` ${b.name.join(" ")} `.includes(` ${a.name.join(" ")} `)))
      .map(({ person }) => person),
  );
  for (const word of new Set(words)) {
    if (word.length < 2 || EVERYDAY.has(word) || ROLE.has(word)) continue;
    const exact = known.filter(({ name }) => name.includes(word));
    const hits =
      exact.length || word.length < NICKNAME
        ? exact
        : known.filter(({ name }) => name.some((w) => w.startsWith(word)));
    const [hit] = hits;
    // One person, and by the first name: a surname alone says too little.
    if (hits.length === 1 && hit?.name[0]?.startsWith(word)) named.add(hit.person);
  }
  return named;
}

/** Whether the text has a first name that fits two of `people` and nothing else in it says which. */
export function namesUnclear(text: string, people: readonly { displayName: string }[]): boolean {
  const named = namedIn(text, people);
  const firsts = people.map((person) => ({
    person,
    first: fold(person.displayName).trim().split(/\s+/u)[0] ?? "",
  }));
  return fold(text)
    .split(/[\s?¿]+/u)
    .some((word) => {
      if (word.length < 2 || EVERYDAY.has(word) || ROLE.has(word)) return false;
      const exact = firsts.filter((f) => f.first === word);
      const hits =
        exact.length || word.length < NICKNAME ? exact : firsts.filter((f) => f.first.startsWith(word));
      return hits.length > 1 && !hits.some((h) => named.has(h.person));
    });
}

const ASKS =
  /\b(?:pasame|pasale|mandame|enviame|envieme|necesito que|necesita que|hace falta que|te pide que|me puedes|puedes|podrias|puede usted|haz|hazme|prepara|preparame|revisa|dime|confirmame|avisame cuando|por favor|please|can you|could you|would you|send me|i need you to|let me know|prepare|review)\b/u;

/** What a message plainly asks for, whatever kind the model gave it. */
export function asksSomething(text: string): "question" | "request" | null {
  if (ASKS.test(fold(text))) return "request";
  return /[?¿]/u.test(text) ? "question" : null;
}

const SPANISH =
  /[¿¡ñ]|\b(?:el|la|los|las|un|una|de|del|que|por|para|con|esta|este|eso|como|cuando|donde|puedes|necesito|dime|hola|gracias|quiere|tiene|hay|si)\b/iu;
/** The language of a sentence the API writes about a person's text. */
export function inSpanish(text: string): boolean {
  const words = fold(text);
  if (SPANISH.test(text) || SPANISH.test(words)) {
    return !/\b(?:the|and|you|please|with|this|what|when|is|are)\b/u.test(words);
  }
  return false;
}
