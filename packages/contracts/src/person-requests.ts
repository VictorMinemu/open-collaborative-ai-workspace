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
  .refine((x) => !x.text || x.action === "answer" || x.action === "decline", "Only an answer carries text");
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
    .replace(/[^\p{L}\p{N}?¿']+/gu, " ")
    .trim();

/** The person's own words: without quoted lines, code blocks and text in quotation marks. */
export function ownWords(body: string): string {
  return body
    .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/gu, " ")
    .replace(/^\s*>.*$/gmu, " ")
    .replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu, " ");
}

/**
 * Whether the text names this person, as whole words: by their full name, or by their first name when none of the
 * `others` shares it. A text that fits somebody else as well names nobody.
 */
export function namesPerson(text: string, displayName: string, others: readonly string[] = []): boolean {
  const words = ` ${fold(text)} `;
  const full = fold(displayName);
  const first = full.split(" ")[0] ?? "";
  if (!full) return false;
  const rest = others.map(fold);
  if (words.includes(` ${full} `))
    return !rest.some((o) => o === full || (o.includes(full) && words.includes(` ${o} `)));
  return first.length > 1 && words.includes(` ${first} `) && !rest.some((o) => o.split(" ")[0] === first);
}

const ASKS =
  /\b(?:pasame|pasale|mandame|enviame|envieme|necesito que|necesita que|hace falta que|te pide que|me puedes|puedes|podrias|puede usted|haz|hazme|prepara|preparame|revisa|dime|confirmame|avisame cuando|por favor|please|can you|could you|would you|send me|i need you to|let me know|prepare|review)\b/u;

/** What a message plainly asks for, whatever kind the model gave it. */
export function asksSomething(text: string): "question" | "request" | null {
  if (ASKS.test(fold(text))) return "request";
  return /[?¿]/u.test(text) ? "question" : null;
}

const WITHOUT_ASKING =
  /\b(?:sin (?:que me )?pregunt\w*(?: nada)?|no (?:hace falta que |tienes que |necesitas )?(?:me )?pregunt\w+(?: nada)?|without asking(?: me)?|(?:do not|don't|no need to) ask(?: me)?)\b/gu;
const NEGATION =
  /\b(?:no|nunca|jamas|ya no|tampoco|salvo|excepto|menos|quita|retira|not|never|don't|doesn't|except|unless|stop)\b/u;
const STANDING =
  /\b(?:todo|todas?|siempre|cualquier|lo que|cuando|de ahora en adelante|a partir de ahora|everything|anything|whatever|always|whenever|from now on|all)\b/u;
const PERMISSION =
  /\b(?:adelante|hazlo|haz|dale|acepta\w*|autoriz\w+|permit\w+|puedes?|si|ok|vale|go ahead|do it|allow\w*|approve\w*|accept\w*|may|can|yes)\b/u;
const TRUST = /\b(?:confia|confio|fiate|me fio|trust)\b/u;

/**
 * Whether the person's own message gives standing permission for this person's requests ("todo lo que me pida Nacho,
 * adelante"). A quote never counts, a negation or an exception never counts, and the message has to be short: a pasted
 * document is not a statement. Pure and deliberately narrow; the card and Settings are always there.
 */
export function trustStatement(body: string, displayName: string, others: readonly string[] = []): boolean {
  const own = ownWords(body).trim();
  if (!own || own.length > 400 || own !== body.trim()) return false;
  if (!namesPerson(own, displayName, others)) return false;
  const words = fold(own);
  const unasked = WITHOUT_ASKING.test(words);
  WITHOUT_ASKING.lastIndex = 0;
  const rest = words.replace(WITHOUT_ASKING, " ");
  if (NEGATION.test(rest) || /[?¿]/u.test(own)) return false;
  return TRUST.test(rest) || (STANDING.test(rest) && (PERMISSION.test(rest) || unasked));
}

const GO_AHEAD =
  /\b(?:dile|diles|decile|contesta|contestale|responde|respondele|envia|enviale|envialo|enviaselo|manda|mandale|mandalo|mandaselo|si|vale|ok|okay|hazlo|haz|adelante|dale|perfecto|tell|reply|answer|send|yes|sure|go ahead|do it)\b/u;

/** Whether the person's own message tells their agent to go ahead with something now. */
export function goAhead(body: string): boolean {
  const words = fold(ownWords(body));
  return GO_AHEAD.test(words) && !/^(?:no|not|don't|nunca|never)\b/u.test(words);
}

const SAYS_NO =
  /^(?:no|nope)\b|\b(?:que no|di no|rechaz\w+|declin\w+|deniega\w*|niega\w*|reject|refuse|say no|tell \w+ no)\b/u;

/** Whether the person's own message turns something down. A question never does. */
export function saysNo(body: string): boolean {
  const own = ownWords(body);
  return SAYS_NO.test(fold(own)) && !/[?¿]/u.test(own);
}

/** However long the person's message is, no more words than these may be the model's. */
const ADDED_WORDS_MAX = 8;
/**
 * Whether an answer says only what the person just wrote ("dile que el viernes a las 10"), so it can go out without
 * another tap. New facts, a number, an address or a link they did not write make it wait for their Send: a chat that
 * holds a colleague's text must not be able to add anything to the answer.
 */
export function fromOwnWords(answer: string, body: string): boolean {
  const wordsOf = (text: string) => fold(text).split(/[\s?¿]+/u);
  const own = new Set(wordsOf(ownWords(body)));
  const words = wordsOf(answer).filter((w) => w.length > 2 || /\p{N}/u.test(w));
  if (answer.length > body.length * 2 + 60 || /[@/\\]|\.\p{L}/u.test(answer)) return false;
  const added = words.filter((w) => !own.has(w));
  return (
    !added.some((w) => /\p{N}/u.test(w)) &&
    added.length <= Math.min(ADDED_WORDS_MAX, Math.max(2, Math.floor(words.length * 0.3)))
  );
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
