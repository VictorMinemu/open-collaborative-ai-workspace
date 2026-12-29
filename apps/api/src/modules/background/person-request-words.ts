import { ownWords } from "@ocw/contracts";

/**
 * ADR-0151: what the server checks in a person's words before their agent acts on them in a chat that holds a
 * colleague's text. The model judges what they meant, whatever the wording. These checks only close the ways a text in
 * that chat could turn the judgement around, so each one finds a reason to ask, never a permission.
 */

const plain = (text: string) =>
  ` ${text
    .normalize("NFC")
    .toLowerCase()
    // "sí" is a yes; "si" may open a condition.
    .replace(/(?<!\p{L})sí(?!\p{L})/gu, " ")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim()} `;

const NO =
  "no|nunca|jamas|tampoco|ni|sin|dej\\w*|evit\\w*|olvid\\w*|rechaz\\w*|cancel\\w*|not|never|without|stop|forget|don't|dont|doesn't|won't|can't|cannot";
const LIMIT =
  "pero|solo|solamente|salvo|excepto|menos|hasta|cuando|mientras|en cuanto|en caso|una vez|siempre que|siempre y|a condicion|but|though|only|unless|except|until|when|while|once|as long as|as soon as|if";
const LATER = "esper\\w*|luego|despues|todavia|aun|un momento|wait|hold on|later|yet";
/** "si me manda la factura"; not "si, hazlo", "claro que si" or "dile que si", a yes typed without its accent. */
const IF =
  "(?<! claro que) si (?!(?:hazlo|haz|hazle\\w*|dale|dasel\\w*|adelante|claro|por favor|porfa|por supuesto|por mi|vale|okay|ok|dile\\w*|(?:contesta|envia|manda|pasa|responde|escribe)(?:lo|le|les|sel[oa]s?)|perfecto|genial|venga|tira|tal cual|exacto|gracias|lo del?|y|si|que|a (?:\\S+ ){1,3}(?:dil|haz|pasa|manda|envia|contesta)(?:e|le|les|sel[oa]s?)) )(?=\\S)";
const word = (words: string) => new RegExp(` (?:${words})(?= )`, "u");

/** A "no" or a "later" that takes nothing back. */
const HARMLESS =
  / (?:(?:no|sin)(?: hace falta| tienes| necesitas)?(?: que)?(?: me| nos)? (?:pregunt|consult|avis)\w*|(?:no hay|sin) (?:ningun )?problema|no pasa nada|no te preocupes|no hace falta que me digas nada|por que no|cuando (?:puedas|quieras|tengas un (?:rato|momento))|y luego (?:avisame|cuentame|dime|me (?:avisas|cuentas|dices))|siempre que (?:\S+ ){0,3}?(?:pida|necesite|quiera|mande|diga|pregunte|escriba)|why not|no problem|no worries|when you can|(?:don't|without|no need to) (?:ask|asking|check|checking)(?: me| with me)?)(?= )/gu;

const reasons = `${NO}|${LIMIT}`;
/** Whether what surrounds a text has a "no" or a condition that may change it. */
const changes = (around: string) => {
  const said = around.replace(HARMLESS, " ");
  return word(reasons).test(said) || new RegExp(IF, "u").test(said);
};

/** Whether the message has a "no", a condition or a question, so that a "yes" is not all it says. */
export function doubtful(body: string): boolean {
  const own = ownWords(body);
  const said = plain(own).replace(HARMLESS, " ");
  return /[?¿]/u.test(own) || word(LATER).test(said) || changes(said);
}

const LASTING =
  / (?:(?<! (?:como|lo de|la de|el de|los de|las de|de) )siempre(?! que (?!(?:\S+ ){0,3}?(?:pida|necesite|quiera|mande|diga|pregunte|escriba) ))|a partir de ahora|de ahora en adelante|desde ahora|desde hoy|cada vez que|cualquier cosa que|(?:lo|cuanto|cosas) (?:que )?(?:\S+ ){0,4}?(?:pida|pidan|quiera|necesite|diga|mande|pregunte|solicite|encargue)|confi(?:o|a|ar)(?! en que)|me fio|fiate|carta blanca|via libre|always|whatever|anything|everything|every time|from now on|trust)(?= )/gu;
const NAME = "\u0001";
/** Everybody chooses their own display name: in one like "Sam Always" the words count for nothing. */
const masked = (text: string, names: readonly string[]) =>
  names.reduce(
    (t, n) => (plain(n).trim().includes(" ") ? t.replaceAll(plain(n), ` ${NAME} `) : t),
    plain(text),
  );

/** Whether a text speaks of every request to come, not of the one at hand ("lo que me pida", never "lo que pide"). */
export const lasting = (text: string, names: readonly string[] = []): boolean =>
  masked(text, names).search(LASTING) >= 0;

/** Whether the agent's question asks for that: what they ask, always. Not "¿le mando el informe como siempre?" */
export const asksForAll = (question: string, names: readonly string[]): boolean =>
  lasting(question, names) &&
  / (?:pid\w*|pregunt(?:e|a|en|an)|necesit\w*|quier\w*|ask|asks|want|wants|requests?|needs?)(?= )/u.test(
    masked(question, names),
  );

/** "lo que me pida mi madre", "me fío de mi hermano": somebody the server does not know. */
const UNKNOWN =
  /^ (?:(?:de|en) )?(?:mi|mis|su|sus|el|la|los|las|un|una|este|esta|ese|esa|my|the|his|her|their) \S/u;
/** Something to pass on to somebody too, so the names in it may be for that. */
const ALSO_TELLS =
  / (?:dil[ea]s?|deci(?:rle|dle)\w*|avisa\w*|pregunta(?:le|les)|pide(?:le|les)|escribe(?:le|les)|contesta(?:le|les)|manda(?:le|les|selo)|envia(?:le|les|selo)|tell|ask (?!me)|write to|message)(?= )/u;
const NEAR = 4;

/**
 * Whether the lasting words are about the people named (`names`), who then stand close to them. "A lo que me pida mi
 * madre adelante, y dile a Sam que voy" is not about Sam. Without a name nobody unknown may stand there.
 */
export function lastingFor(text: string, names: readonly string[]): boolean {
  const said = masked(text, names);
  if (ALSO_TELLS.test(said)) return false;
  const known = new Set(names.flatMap((n) => plain(n).trim().split(" ")));
  const isName = (w: string) =>
    w === NAME || [...known].some((n) => n === w || (w.length > 3 && n.startsWith(w)));
  const words = (t: string) => t.trim().split(" ").filter(Boolean);
  const found = [...said.matchAll(LASTING)];
  if (found.some((m) => UNKNOWN.test(said.slice(m.index + m[0].length)))) return false;
  if (!known.size) return found.length > 0;
  return found.some((m) =>
    [
      ...words(said.slice(0, m.index)).slice(-NEAR - 1),
      ...words(m[0]),
      ...words(said.slice(m.index + m[0].length)).slice(0, NEAR + 1),
    ].some(isName),
  );
}

/** Said to the agent about the text, and no part of it ("que venga el lunes, pero no le digas lo del despido"). */
const ASIDE =
  / (?:(?:no|sin) (?:(?:se )?(?:lo|le|les) )?(?:dig|deci|cuent|cont|mencion|coment)\w*|entre nosotros|(?:don't|do not|without) (?:tell|say|mention)\w*|between us)(?= )/u;

export interface Excerpt {
  /** The words as the source has them, never as the agent retyped them: a comma can turn a sentence around. */
  text: string;
  before: string;
  after: string;
}

const REST_OF_LINE = /^[^\p{L}\p{M}\p{N}]*(?:\n|$)/u;

/** Where `text` stands in `source`, by its words. Null when any word is another one, missing or in another order. */
export function excerpt(source: string, text: string): Excerpt | null {
  const from = source.normalize("NFC");
  const cut = (t: string) =>
    [...t.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].map((m) => ({
      word: m[0].normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    }));
  const words = cut(from);
  const wanted = cut(text.normalize("NFC"));
  if (!wanted.length || wanted.length > words.length) return null;
  const at = words.findIndex((_, i) => wanted.every((w, k) => words[i + k]?.word === w.word));
  const first = words[at];
  const last = words[at + wanted.length - 1];
  if (!first || !last) return null;
  const opening = /[¿¡(+$€-]*$/u.exec(from.slice(0, first.start))?.[0].length ?? 0;
  const closing = /^[?!.)%€$]*/u.exec(from.slice(last.end))?.[0].length ?? 0;
  return {
    text: from.slice(first.start - opening, last.end + closing),
    before: from.slice(0, first.start - opening),
    after: from.slice(last.end + closing),
  };
}

/** The person's own words to pass on. Null when what is left out could change what they say, or is meant for the agent. */
export function dictated(body: string, text: string): Excerpt | null {
  // Lines they pasted from somebody else are not theirs.
  const found = excerpt(body.replace(/^[ \t]*>.*$/gmu, ""), text);
  if (!found || ASIDE.test(plain(found.text))) return null;
  if (changes(plain(found.before)) || changes(plain(found.after))) return null;
  return / si (?=\S)/u.test(plain(found.after)) ? null : found;
}

/** "Dile", "avisa", "tell": what comes next is for somebody. */
const TELLS =
  /^(?:dil[ea]s?|deci(?:rle|dle)s?|di|avisa\w*|pregunta(?:le|les)?|pide(?:le|les)?|escribe(?:le|les)?|contesta(?:le|les)?|responde(?:le|les)?|manda(?:le|les)?|envia(?:le|les)?|comenta(?:le|les)|recuerda(?:le|les)|tell|ask|reply|answer|say|remind|message)$/u;
const ON =
  /^(?:y|e|and|then|also|ademas|luego|apunt\w*|anot\w*|busc\w*|recuerdame|guard\w*|note|search|remember|save)$/u;
const LEAD = /^(?:a|que|oye|mira|vale|ok|bueno|pues|hola|si|venga|hey|okay|y|e|and|to)$/u;
const COURTESY = /^(?:gracias|porfa|por|favor|vale|ok|okay|please|thanks|thank|you)$/u;

/**
 * Whether the person's words lead to the text: "dile que…", "a Sam que…". "Busca el informe, el margen es del 40%" and
 * "dile que vale y apunta que…" are for the agent. `whole`: a message with nothing else is an answer to them.
 */
export function leadsTo(found: Excerpt, names: readonly string[], whole: boolean): boolean {
  const known = names.flatMap((n) => plain(n).trim().split(" "));
  const isName = (w: string) => known.some((n) => n === w || (w.length > 3 && n.startsWith(w)));
  const split = (t: string) => plain(t).trim().split(" ").filter(Boolean);
  const before = split(found.before);
  const after = split(found.after);
  if (!before.length)
    return after.some((w) => TELLS.test(w)) || (whole && after.every((w) => COURTESY.test(w)));
  const tells = before.findLastIndex((w) => TELLS.test(w));
  if (tells < 0) return (whole || before.some(isName)) && before.every((w) => isName(w) || LEAD.test(w));
  const last = Math.max(tells, before.findLastIndex(isName));
  const tail = before.slice(last + 1);
  return tail.length <= 5 && !tail.some((w) => ON.test(w));
}

/** Somebody else to tell: "y a mi hermano", "a la jefa", "and tell Joe"; not "a las cinco", "a ella que" or "tell him". */
const ANOTHER =
  / (?:a (?!(?:(?:el|ella|ellos|ellas|este|esta|ese|esa) (?:que |si |$)|(?:lo|eso|esto|ver|partir) |las? (?:\d+|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|vez) ))|to (?!(?:him|her|them) )|al |(?:tell|ask) (?!(?:him|her|them|that|if|whether|to) ))(?=\S)/u;

/** Whether the last line says whom something is for ("Para el jefe:"). */
export const addressed = (text: string): boolean =>
  / (?:para|a|al|for|to) /u.test(plain(text.trimEnd().split("\n").at(-1) ?? ""));

/**
 * Whether what is said before a text gives it to the people named there: they stand together ("a Guille y a Marta"),
 * and nobody whose name the server does not know follows them.
 */
export function namedTogether(text: string, names: readonly string[]): boolean {
  const known = names.flatMap((n) => plain(n).trim().split(" "));
  const words = plain(text).trim().split(" ");
  const isName = (w: string) => known.some((n) => n === w || (w.length > 3 && n.startsWith(w)));
  const last = words.findLastIndex(isName) + 1;
  const between = last ? words.slice(words.findIndex(isName), last) : [];
  return (
    between.every((w) => isName(w) || /^(?:y|e|o|u|a|al|and|or|to)$/u.test(w)) &&
    !ANOTHER.test(` ${words.slice(last).join(" ")} `)
  );
}

/** Whether the agent's question is whether to send what it just showed. */
export const asksToSend = (question: string): boolean =>
  / (?:(?:se )?(?:lo|la|le|les) (?:env|mand|pas|dig|contest|respond)\w*|(?:envi|mand|contest|respond)\w*|send|tell|reply|answer) /u.test(
    plain(question),
  );

/** A whole draft the agent showed: it starts a line or follows a colon, and ends with its line. */
export function drafted(shown: string, text: string): Excerpt | null {
  const found = excerpt(shown, text);
  return found && /(?:^|\n|:)[^\p{L}\p{M}\p{N}]*$/u.test(found.before) && REST_OF_LINE.test(found.after)
    ? found
    : null;
}
