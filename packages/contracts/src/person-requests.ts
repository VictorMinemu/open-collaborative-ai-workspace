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
    .replace(/^[ \t]*>.*$/gmu, " ")
    .replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu, " ");
}

/** Words for anybody ("trust her", "confío en mi jefe"): a display name made only of these names nobody. */
const ANYBODY = new Set(
  "a al de del el la los las lo un una mi mis tu tus su sus me te se nos os ti si yo ella ellos ellas usted ustedes nosotros vosotros esto eso todo toda todos todas alguien nadie jefe jefa equipo cliente clientes agente asistente admin administrador empresa gente the my your his her him he she it its we us our they them their this that everyone everybody anyone someone nobody all boss team client customer agent assistant manager company people siempre vale ok okay no adelante hazlo dale claro gracias hola dile tell yes sure please you lo que".split(
    " ",
  ),
);
/**
 * Whether the text names this person, as whole words: by their full name, or by their first name when it is no part of
 * another person's name ("Juan Carlos" never names Carlos Ruiz). A text that fits somebody else as well names nobody.
 */
export function namesPerson(text: string, displayName: string, others: readonly string[] = []): boolean {
  const words = ` ${fold(text)} `;
  const full = fold(displayName);
  const first = full.split(" ")[0] ?? "";
  if (!full || full.split(" ").every((w) => ANYBODY.has(w))) return false;
  const rest = others.map(fold);
  if (full !== first && words.includes(` ${full} `))
    return !rest.some((o) => o === full || (` ${o} `.includes(` ${full} `) && words.includes(` ${o} `)));
  // Everybody chooses their own display name: one that is an everyday word ("Vale") needs the full name.
  if (first.length < 2 || ANYBODY.has(first)) return false;
  return words.includes(` ${first} `) && !rest.some((o) => o.split(" ").includes(first));
}

const ASKS =
  /\b(?:pasame|pasale|mandame|enviame|envieme|necesito que|necesita que|hace falta que|te pide que|me puedes|puedes|podrias|puede usted|haz|hazme|prepara|preparame|revisa|dime|confirmame|avisame cuando|por favor|please|can you|could you|would you|send me|i need you to|let me know|prepare|review)\b/u;

/** What a message plainly asks for, whatever kind the model gave it. */
export function asksSomething(text: string): "question" | "request" | null {
  if (ASKS.test(fold(text))) return "request";
  return /[?¿]/u.test(text) ? "question" : null;
}

// The rules below decide what a chat message lets the agent do without a tap. The model may be led by a colleague's text,
// so each rule reads the whole message against a short closed list: one word it does not know and the answer is "no",
// which only means that the person taps the card or uses Settings. Never widen one into "contains".

const escaped = (words: string) => words.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
/** The person as a message may write them: the full or the first name. */
const nameOf = (displayName: string) => {
  const full = fold(displayName);
  return `(?:${escaped(full)}|${escaped(full.split(" ")[0] ?? full)})`;
};

const UNASKED =
  "(?:sin preguntar(?:me|nos)?(?: nada)?|sin que (?:me )?preguntes?(?: nada)?|no (?:hace falta que )?me preguntes|no hace falta (?:que preguntes|preguntarme)|without asking(?: me)?|(?:don't|do not|no need to) ask me)";
const FROM_NOW = "(?:de ahora en adelante|a partir de ahora|desde ahora|desde hoy|from now on)";
const POLITE = "(?:oye|hola|mira|vale|ok|okay|hey|por favor|please|gracias|thanks|thank you)";
const DO = "(?:adelante|hazlo|haz|dale|aceptalo|autorizado|go ahead|do it|just do it)";
const WILL_ASK = "(?:pida|solicite|necesite|pregunte|encargue|quiera)";

/** The whole message is one standing permission for this person's requests, and nothing else. */
function standingPermission(n: string): RegExp {
  const all = `(?:todo lo que|cualquier cosa que)`;
  const will = `(?:(?:(?:me|te|nos) )?${WILL_ASK} ${n}|${n} (?:(?:me|te|nos) )?${WILL_ASK})`;
  // "Todo lo que me pide Nacho, adelante". Without "me" it may be about one message.
  const asks = `(?:(?:me|nos) pide ${n}|${n} (?:me|nos) pide)`;
  const theirs = `(?:whatever|anything|everything) ${n} (?:asks?(?: me| you)?(?: for)?|needs|requests)`;
  const core = [
    `${all} (?:${will}|${asks}) ${DO}`,
    `${all} ${will} ${UNASKED}`,
    `lo que ${will}(?: ${DO})? (?:siempre|${UNASKED})`,
    `lo que ${will} (?:hazlo siempre|siempre adelante)`,
    `(?:haz|acepta|adelante con)(?: siempre)? ${all} ${will}`,
    `(?:haz|acepta) siempre lo que ${will}`,
    `(?:haz|acepta) lo que ${will} (?:siempre|${UNASKED})`,
    `(?:confia|fiate|confio|me fio)(?: siempre| totalmente| plenamente)? (?:en|de) ${n}`,
    `${theirs} (?:${DO}|${UNASKED})`,
    `(?:always )?(?:do|accept) ${theirs}`,
    `always do what ${n} asks`,
    `(?:i |always )?trust ${n}`,
  ].join("|");
  const before = `(?:(?:${POLITE}|${FROM_NOW}|${UNASKED}) )*`;
  const after = `(?: (?:${POLITE}|${FROM_NOW}|${UNASKED}|siempre|always))*`;
  return new RegExp(`^${before}(?:${core})${after}$`, "u");
}

/**
 * Whether the person's own message gives standing permission for this person's requests ("todo lo que me pida Nacho,
 * adelante"). It has to be the whole message: a quote, a question, a limit, a condition or any other word makes it
 * something else.
 */
export function trustStatement(body: string, displayName: string, others: readonly string[] = []): boolean {
  const own = body.trim();
  if (!own || own.length > 200 || own !== ownWords(body).trim() || /[?¿]/u.test(own)) return false;
  return namesPerson(own, displayName, others) && standingPermission(nameOf(displayName)).test(fold(own));
}

/**
 * Whether the message chooses one of the two careful levels ("pregúntame antes", "solo avísame"). `narrows`: it takes
 * trust away, so saying only that is enough too.
 */
export function choosesLevel(body: string, level: "ask" | "notify", narrows: boolean): boolean {
  const words = fold(ownWords(body));
  if (
    narrows &&
    /\b(?:no (?:te )?(?:confies|fies)|deja de confiar|quita\w* (?:el |ese )?permiso|retira\w* (?:el |ese )?permiso|(?:stop|don't) trust(?:ing)?)\b/u.test(
      words,
    )
  )
    return true;
  if (level === "notify")
    return /\b(?:solo (?:avisa|avisame|avisarme|me avisas|me avises|quiero que me avises)|(?:just|only) (?:tell|notify) me|just let me know)\b/u.test(
      words,
    );
  return (
    /\b(?:pregunta(?:me|rme)|me preguntes?|consulta(?:me|melo|rme)|ask me|check with me)\b/u.test(words) &&
    // "Que Nacho no me pregunte", "never ask me".
    !/\b(?:no|nunca|jamas|sin|never|not|don't|without|stop)\b/u.test(words)
  );
}

const set = (words: string) => new Set(words.split(" "));
const YES = set(
  "si vale ok okay claro adelante hazlo haz dale perfecto contesta contestale responde respondele envialo enviaselo mandalo mandaselo pasaselo yes yep sure go do answer reply",
);
const WITH_YES = set(
  "dile que lo te a pide ha pedido eso por favor gracias ya ahora mismo oye venga tell him her them it ahead please thanks that",
);
const REFUSES = set("rechaza rechazalo rechazala declina declinalo reject refuse decline");
const WITH_NO = set(
  "no nope dile contestale respondele di que lo a de puedo siento por favor gracias peticion say tell him her them it sorry i can't cannot please thanks",
);

/** "Ok, gracias" thanks somebody; with thanks, the yes has to be an order. */
const ORDERS = set(
  "adelante hazlo haz dale contesta contestale responde respondele envialo enviaselo mandalo mandaselo pasaselo go do answer reply",
);
const THANKS = set("gracias thanks");

/** The folded words of a message, without the name of the person it is about. Null when it asks something. */
function plainWords(body: string, displayName: string): string[] | null {
  const own = ownWords(body);
  if (/[?¿]/u.test(own)) return null;
  const name = new Set(fold(displayName).split(" "));
  return fold(own)
    .split(" ")
    .filter((w) => w && (!name.has(w) || YES.has(w) || w === "no"));
}

/** "si es de dinero…": a condition. "Sí", "si," and "si" before an order are a yes. */
const isConditional = (own: string) =>
  /(?:^|[^\p{L}])si\s+(?!(?:hazlo|haz|dale|adelante|claro|por favor|vale|ok|dile|contesta|envia|manda|responde))\p{L}/u.test(
    own.normalize("NFC").toLowerCase(),
  );

/** Whether the person's own message only says yes to the work ("sí, hazlo"). */
export function tellsToDo(body: string, displayName = ""): boolean {
  const words = plainWords(body, displayName);
  return (
    !!words &&
    words.some((w) => YES.has(w)) &&
    words.every((w) => YES.has(w) || WITH_YES.has(w)) &&
    (!words.some((w) => THANKS.has(w)) || words.some((w) => ORDERS.has(w))) &&
    !isConditional(ownWords(body))
  );
}

/** Whether the person's own message only turns it down ("dile que no", "recházalo"). */
export function saysNo(body: string, displayName = ""): boolean {
  const words = plainWords(body, displayName);
  if (!words?.every((w) => REFUSES.has(w) || WITH_NO.has(w))) return false;
  const no = words.some((w) => w === "no" || w === "nope" || w === "can't" || w === "cannot");
  // "No lo rechaces" and "no… rechaza" are no refusal.
  return words.some((w) => REFUSES.has(w)) !== no;
}

const accentless = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase();
const tidy = (t: string) => t.normalize("NFC").replace(/\s+/gu, " ").trim();
const OPENING = "(?:(?:oye|vale|ok|okay|hola|si|por favor|please|yes)[, ]+)*";

/** Who an answer or a message is for. `here`: the chat is the standing one about them, so "dile que…" is enough. */
export type Addressee = { name: string; here: boolean };

type Lead = { verbs: string; bare: string; joins: string };
/** What follows "dile a Ana que" or "pregúntale si", as typed, and the word that joined it. Null when the message does
 * not start by telling the agent to say something to exactly this person: "dile a Marta que… Nacho" is for Marta. */
function afterLead(body: string, to: Addressee, l: Lead): { join: string; said: string } | null {
  const own = tidy(body);
  const plain = accentless(own);
  // Offsets only carry over when no letter changed length.
  if (plain.length !== own.length) return null;
  const full = accentless(tidy(to.name));
  const first = full.split(" ")[0] ?? "";
  const names = [full, first].filter((n) => /\p{L}/u.test(n)).map(escaped);
  const named = names.length ? `(?:${l.verbs}) (?:a |to )?(?:${names.join("|")})(?: know)?` : null;
  // Without a name, "a" or "to" would start another one ("dile a Marta"); "a qué hora" does not.
  const bare = to.here ? `(?:${l.bare})(?! (?:a|to) (?!que |cual |quien ))` : null;
  const who = [named, bare].filter(Boolean).join("|");
  if (!who) return null;
  const lead = new RegExp(
    `^${OPENING}(?:${who})(?![\\p{L}\\p{N}'-])(?! (?:y|e|o|u|and|or|del|de(?! que)) )[,:]?(?: (${l.joins})(?![\\p{L}\\p{N}]))?[ ,:]*`,
    "u",
  ).exec(plain);
  if (!lead) return null;
  // "Dile a Ana Gil que…" is not for Ana Ruiz: what looks like a surname follows the name.
  if (!lead[1] && /^(?!a )\p{L}+(?<!me)(?: \p{L}+)? (?:que|that|si|if) /u.test(plain.slice(lead[0].length)))
    return null;
  return { join: lead[1] ?? "", said: own.slice(lead[0].length) };
}

const ANSWER: Lead = {
  verbs: "dile|decile|contesta|contestale|responde|respondele|tell|answer",
  bare: "dile|decile|contesta|contestale|responde|respondele|(?:tell|answer) (?:him|her|them)",
  joins: "que|that",
};
/** Whether the message starts by telling the agent to answer this person ("dile que el lunes"). */
export const tellsToAnswer = (body: string, to: Addressee): boolean => afterLead(body, to, ANSWER) !== null;

const sentence = (t: string) =>
  tidy(t)
    .toLowerCase()
    .replace(/, que /gu, ", ")
    .replace(/^[¡\s]+|[\s.!]+$/gu, "");
/** Said to the agent about the answer, and no part of it. */
const ASIDE =
  /\b(?:(?:no|sin) (?:(?:se )?(?:lo|le|les) )?(?:diga\w*|deci\w*|cuente\w*|conta\w*|mencion\w*|comente\w*)|entre nosotros|(?:don't|do not|without) (?:tell|say|mention)\w*|between us)\b/u;

/**
 * Whether an answer is exactly what the person just told their agent to say ("dile que el viernes a las 10"), letter by
 * letter apart from capitals and the full stop. Only then does it leave without another tap: a number, a "no", an order
 * of words or a comma carries meaning, and a colleague's text could make the agent change any of them.
 */
export function isTheirAnswer(answer: string, body: string, to: Addressee): boolean {
  if (ownWords(body) !== body || ASIDE.test(accentless(tidy(body)))) return false;
  const said = sentence(afterLead(body, to, ANSWER)?.said ?? "");
  if (!said) return false;
  // "Si" alone is a yes typed without its accent.
  const plainYes = (t: string) => (t === "si" ? "sí" : t);
  return plainYes(sentence(answer)) === plainYes(said);
}

const TELL: Lead = {
  verbs: "dile|decile|avisa|avisale|recuerda|recuerdale|comenta|comentale|cuentale|tell|remind|let",
  bare: "dile|decile|avisale|recuerdale|comentale|cuentale|(?:tell|remind) (?:him|her|them)|let (?:him|her|them) know",
  joins: "de que|que|that",
};
const REQUEST: Lead = {
  verbs: "pide|pidele|ask",
  bare: "pidele|ask (?:him|her|them)",
  joins: "que si|que|to",
};
const QUESTION: Lead = {
  verbs: "pregunta|preguntale|ask",
  bare: "preguntale|ask (?:him|her|them)",
  joins: "que si|que|si|if|whether",
};

/** Carry nothing, in either text. */
const EMPTY = set("que el la los las un una es the is are");
/** How a word for them becomes a word to them. Never "me", "mi" or "I": those stay whose they are. */
const TO_READER: Record<string, string> = {
  le: "te",
  se: "te",
  su: "tu",
  sus: "tus",
  her: "your",
  his: "your",
};
/** Courtesy the agent may add. */
const COURTESY = set("me puedes podrias por favor please can could would you");
const GREETING = /^(?:(?:hola|buenas|hi|hello|hey|por favor|please)[,!. ]+)+/iu;
const FAREWELL = /(?:[,. ]+(?:gracias|por favor|please|thanks|thank you))+$/iu;
const PERSON_ENDINGS = set("s a e as es an en n me ame eme ar er ir arme erme irme");
/** Words, numbers and every other mark, each one a token: a comma or a minus sign can change what is said. */
const tokens = (t: string) =>
  (
    tidy(t)
      .toLowerCase()
      .replace(/[¿¡]/gu, "")
      .replace(/[\s.!?]+$/u, "")
      .replace(GREETING, "")
      .replace(FAREWELL, "")
      .replace(/[\s.!?]+$/u, "")
      .match(/\p{N}(?:[\p{N}.,:]*\p{N})?|[\p{L}\p{M}']+|[^\s\p{L}\p{N}]/gu) ?? []
  ).filter((w) => !EMPTY.has(accentless(w)));

/** One word, or the same verb turned to the reader ("viene", "vienes"; "pase", "pasas"). A changed tense is another. */
function sameWord(a: string, b: string): boolean {
  if (a === b || TO_READER[a] === b) return true;
  if (!/^\p{L}+$/u.test(a + b)) return false;
  const [x, y] = [accentless(a), accentless(b)];
  // "Pago" and "pagó", "si" and "sí": an accent at the end is another word.
  if (x === y) return a.at(-1) === b.at(-1);
  let same = 0;
  while (same < Math.min(x.length, y.length) && x[same] === y[same]) same++;
  const ending = (w: string) => w.length === same || PERSON_ENDINGS.has(w.slice(same));
  return same >= 3 && ending(x) && ending(y);
}

/**
 * Whether a message to a colleague says only what the person just told their agent to say to them, turned to its reader
 * ("pregúntale si viene el lunes" → "¿Vienes el lunes?"): the same words, figures and marks in the same order, nothing
 * missing, and a question only when they asked one. For a chat that holds other people's text; elsewhere the agent may
 * write it.
 */
export function isTheirMessage(message: string, body: string, to: Addressee): boolean {
  if (/[@/\\]|\.\p{L}/u.test(message) || ownWords(body) !== body || ASIDE.test(accentless(tidy(body))))
    return false;
  const asks = /[?¿]/u.test(message);
  const fits = (l: Lead, may: (join: string, said: string) => boolean): boolean => {
    const lead = afterLead(body, to, l);
    if (!lead || !may(lead.join, lead.said)) return false;
    const own = tokens(lead.said);
    let at = 0;
    for (const word of tokens(message)) {
      const next = own[at];
      if (next !== undefined && sameWord(next, word)) at++;
      else if (!COURTESY.has(accentless(word))) return false;
    }
    return own.length > 0 && at === own.length;
  };
  return (
    fits(TELL, (_join, said) => asks === /[?¿]/u.test(said)) ||
    fits(REQUEST, (join) => join !== "que si" || asks) ||
    fits(QUESTION, () => asks)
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
