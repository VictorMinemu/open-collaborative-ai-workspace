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

const EVERYDAY =
  /^(?:tod[oa]s?|siempre|vale|ok|okay|si|no|adelante|hazlo|dale|claro|gracias|hola|dile|tell|yes|all|sure|please|you|me|yo|el|ella|la|lo|que)$/u;
/**
 * Whether the text names this person, as whole words: by their full name, or by their first name when it is no part of
 * another person's name ("Juan Carlos" never names Carlos Ruiz). A text that fits somebody else as well names nobody.
 */
export function namesPerson(text: string, displayName: string, others: readonly string[] = []): boolean {
  const words = ` ${fold(text)} `;
  const full = fold(displayName);
  const first = full.split(" ")[0] ?? "";
  if (!full) return false;
  const rest = others.map(fold);
  if (full !== first && words.includes(` ${full} `))
    return !rest.some((o) => o === full || (` ${o} `.includes(` ${full} `) && words.includes(` ${o} `)));
  // Everybody chooses their own display name: one that is an everyday word ("Vale") needs the full name.
  if (first.length < 2 || EVERYDAY.test(first)) return false;
  return words.includes(` ${first} `) && !rest.some((o) => o.split(" ").includes(first));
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
  /\b(?:no|ni|nunca|jamas|tampoco|salvo|excepto|menos|quita|retira|not|never|don't|doesn't|can't|cannot|won't|except|unless|stop)\b/u;
const STANDING =
  /\b(?:tod[oa]s?|siempre|cualquier|cuando|cada vez|de ahora en adelante|a partir de ahora|everything|anything|whatever|always|whenever|from now on|all)\b/u;
const PERMISSION =
  /\b(?:adelante|hazlo|haz|dale|acept[aeo]\w*|autori[cz]\w+|permit\w+|puedes|contesta\w*|responde\w*|atiende\w*|go ahead|do (?:it|what|whatever|anything|everything)|allow\w*|approve\w*|accept\w*|you (?:can|may))\b/u;
/** Something passed on, already done, or limited to a time or a subject is no standing permission. */
const OTHER_THAN_STANDING =
  /\b(?:dile|diles|decile|digale|tell|say|he|hice|hemos|hecho|did|done|i (?:do|will|can|always)|solo|solamente|only|pero|but|hoy|manana|semana|hasta|today|tomorrow|week|until)\b/u;
const ASKING =
  "(?:pid[ea]n?|dice|diga|necesit[ea]|mand[ea]|pregunt[ea]|solicit[ea]|encarg[ea]|encargue|quier[ea])";

const escaped = (words: string) => words.replace(/[^\p{L}\p{N} ]/gu, "\\$&");
/** "Todo lo que me pida Nacho", "whatever Nacho asks", "las peticiones de Nacho": this person's requests, as such. */
const theirRequests = (name: string) =>
  new RegExp(
    `\\b(?:lo que (?:(?:me|te|nos) )?${ASKING} ${name}|(?:lo que|cuando|siempre que|cada vez que) ${name} (?:(?:me|te|nos) )?${ASKING}|(?:cuando|siempre que|cada vez que) (?:(?:me|te|nos) )?${ASKING}(?: algo)? ${name}|(?:peticiones|preguntas|mensajes|encargos|solicitudes) de ${name}|(?:what|whatever|anything|everything|all|when|whenever|that) ${name} (?:asks?|says?|wants?|needs?|requests?|sends?)|(?:requests|questions|messages) from ${name}|${name}'s (?:requests|questions|messages))(?![\\p{L}\\p{N}])`,
    "u",
  );
const trusts = (name: string) =>
  new RegExp(
    `\\b(?:(?:confia|confio|fiate|me fio)(?: siempre| totalmente| plenamente)? (?:en|de)|trust) ${name}(?![\\p{L}\\p{N}])`,
    "u",
  );

/** "si es de dinero…", "if it is…": a condition. An accented "sí", or "si," before an order, is a yes. */
const isConditional = (own: string) =>
  /(?:^|[^\p{L}])si\s+(?!(?:hazlo|haz|dale|adelante|claro|por favor|porfa|vale|ok|dile|contesta|envia|manda|responde))\p{L}|(?:^|[^\p{L}])(?:if|unless|provided)(?!\p{L})/u.test(
    own.normalize("NFC").toLowerCase(),
  );

/**
 * Whether the person's own message gives standing permission for this person's requests ("todo lo que me pida Nacho,
 * adelante"). The name has to be who asks in that very clause: "dile a Nacho que todo ok" says nothing of the kind. A
 * quote, a question, a negation, an exception, a condition or a limit never counts, and the message has to be short: a
 * pasted document is not a statement. Pure and deliberately narrow; the card and Settings are always there.
 */
export function trustStatement(body: string, displayName: string, others: readonly string[] = []): boolean {
  const own = ownWords(body).trim();
  if (!own || own.length > 400 || own !== body.trim()) return false;
  if (!namesPerson(own, displayName, others)) return false;
  const words = fold(own);
  const unasked = words.search(WITHOUT_ASKING) >= 0;
  const rest = words.replace(WITHOUT_ASKING, " ").replace(/\s+/gu, " ").trim();
  if (/[?¿]/u.test(own) || isConditional(own)) return false;
  if (NEGATION.test(rest) || OTHER_THAN_STANDING.test(rest)) return false;
  const full = fold(displayName);
  const name = `(?:${escaped(full)}|${escaped(full.split(" ")[0] ?? full)})`;
  if (trusts(name).test(rest)) return true;
  // "de ahora en adelante" is when, not a yes.
  const said = rest.replace(/\bde ahora en adelante\b/gu, " ");
  return (
    theirRequests(name).test(rest) &&
    ((STANDING.test(rest) && PERMISSION.test(said)) || (unasked && !/\b(?:esta vez|this time)\b/u.test(rest)))
  );
}

/** Whether the person's own message is about how to treat somebody's requests, and not only about them. */
export function speaksOfAsking(body: string): boolean {
  return /\b(?:pregunt\w*|avis\w*|confi\w+|fi[ae]\w*|permiso|consult\w*|ask|tell me|let me know|notify|trust|permission)\b/u.test(
    fold(ownWords(body)),
  );
}

const GO_AHEAD =
  /\b(?:dile|diles|decile|contesta|contestale|responde|respondele|envia|enviale|envialo|enviaselo|manda|mandale|mandalo|mandaselo|si|vale|ok|okay|hazlo|haz|adelante|dale|perfecto|tell|reply|answer|send|yes|sure|go ahead|do it)\b/u;

/** Whether the person's own message tells their agent to answer now. */
export function goAhead(body: string): boolean {
  const own = ownWords(body);
  const words = fold(own);
  return GO_AHEAD.test(words) && !/^(?:no|not|don't|nunca|never)\b/u.test(words) && !/[?¿]/u.test(own);
}

/** An answer to pass on ("tell them Monday"), not an order to do the work. "Tell them yes" is one. */
const ONLY_AN_ANSWER =
  /\b(?:(?:dile|diles|decile|contestale|respondele) que|(?:tell|answer) (?:him|her|them)(?: that)?) (?!(?:si|vale|ok|okay|yes|sure|perfecto|adelante)\b)/u;

/** Whether it tells their agent to do the work now: a plain yes, with no "no", no condition and no question in it. */
export function tellsToDo(body: string): boolean {
  const own = ownWords(body);
  const words = fold(own);
  return (
    goAhead(own) &&
    !NEGATION.test(words) &&
    !isConditional(own) &&
    !ONLY_AN_ANSWER.test(words) &&
    !/\bvale la pena\b/u.test(words)
  );
}

const SAYS_NO =
  /^(?:no|nope)\b|\b(?:que no|di no|rechaz\w+|declin\w+|deniega\w*|niega\w*|reject|refuse|say no|tell \w+ no)\b/u;

/** Whether the person's own message turns something down. A question never does. */
export function saysNo(body: string): boolean {
  const own = ownWords(body);
  return SAYS_NO.test(fold(own)) && !/[?¿]/u.test(own);
}

/** Words that carry a message without adding to it: greetings, courtesy, and the ways to put a question or a request. */
const GLUE = new Set(
  "hola buenas gracias por favor que me te le lo la los las un una el al del de en con para y o a es se su tu mi si puedes podrias puede necesito pasame mandame enviame dime confirmame avisame dile diles decile contesta contestale responde respondele pregunta preguntale pide pidele avisa avisale oye vale agente traves hi hello hey thanks thank you please can could would the an to and or of in for is are do does did me my your i send tell ask reply answer let know".split(
    " ",
  ),
);
const POLARITY = new Set(
  "no ni nunca jamas tampoco not never don't doesn't can't cannot won't yes nada nadie nothing nobody sin without".split(
    " ",
  ),
);
/** Two forms of one word ("viene", "vienes"), never two words that only start alike. */
const sameWord = (a: string, b: string) => {
  const need = Math.max(4, Math.min(a.length, b.length) - 2);
  return a.length >= need && a.slice(0, need) === b.slice(0, need);
};

/**
 * Whether a text says only what the person just wrote ("dile que el viernes a las 10"), so it can go out without
 * another tap. Anything they did not write makes it wait for them: a chat that holds a colleague's text must not be able
 * to add a word, a number or a link, nor to turn a no into a yes. `whole` (an answer): nothing they said may be missing
 * either, a condition least of all.
 */
export function fromOwnWords(text: string, body: string, p: { whole?: boolean } = {}): boolean {
  if (text.length > body.length * 2 + 60 || /[@/\\]|\.\p{L}/u.test(text)) return false;
  const wordsOf = (t: string) =>
    fold(t)
      .split(/[\s?¿]+/u)
      .filter(Boolean);
  const own = wordsOf(ownWords(body));
  const words = wordsOf(text);
  const has = (list: readonly string[], w: string) => list.some((x) => x === w || sameWord(x, w));
  if (words.some((w) => !GLUE.has(w) && !has(own, w))) return false;
  const polarity = (list: readonly string[]) => list.filter((w) => POLARITY.has(w)).sort();
  if (polarity(words).join(" ") !== polarity(own).join(" ")) return false;
  // "Sí" is a yes only when they wrote it.
  const yes = (t: string) => /(?:^|[^\p{L}])sí(?!\p{L})/u.test(t.normalize("NFC").toLowerCase());
  if (yes(text) && !own.includes("si")) return false;
  if (!p.whole) return true;
  const missing = own.filter((w) => !GLUE.has(w) && !has(words, w));
  return (
    missing.length <= 1 &&
    !missing.some((w) => /\p{N}/u.test(w)) &&
    !(isConditional(ownWords(body)) && !words.includes("si") && !words.includes("if"))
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
