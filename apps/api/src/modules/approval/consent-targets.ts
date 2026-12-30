import { readWidget } from "@ocw/contracts";

/**
 * ADR-0150: whether an action goes only where the person said. Pure. Used once outside content reached the chat's
 * agent: the person's yes still counts, but an email or a page must not choose who receives something. It judges
 * destinations only; whether the person agreed is the model's judgement.
 */

export interface TargetEvidence {
  /** The person's own recent messages in this conversation, without quotes. */
  own: readonly string[];
  /** What the agent showed them between their previous message and the one that gives permission. */
  seen: readonly string[];
  /** Members and recipients the person approved before. An address counts when the person used one of its names. */
  people: readonly {
    email: string;
    names: readonly string[];
    /** Not a member: the only name known is the one in the address, which may be nobody's. */
    derived?: boolean;
  }[];
}

/**
 * `addresses`: every email address, link, host and phone number. `ids` adds destination fields and ids. `strict` also
 * needs at least one destination the person named.
 */
export type TargetLevel = "addresses" | "ids" | "strict";

const EMAIL = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;
const URL_LIKE =
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s<>"'`)\]}]+|\b(?:[\p{L}\p{N}-]+\.)+(?:\p{L}{2,24})(?::\d+)?(?:\/[^\s<>"'`)\]}]*)?/giu;
const PHONE = /(?<![\p{L}\p{N}])\+?\d[\d ().-]{6,18}\d(?![\p{L}\p{N}])/gu;
const DESTINATIONS =
  "(?:^|_)(?:to|cc|bcc|recipients?|destination|target|emails?|address(?:es)?|channels?|domain|url|link|host|webhook|phone|contacts?|audience|attendees?|invitees?|guests?|users?|members?|groups?|chat|room|folder|parent)";
const DESTINATION_KEY = new RegExp(`${DESTINATIONS}(?:_|$)`);
/** The field holds the destination itself. `email_body` and `user_message` only mention one. */
const NAMES_DESTINATION = new RegExp(`${DESTINATIONS}(?:_(?:ids?|names?))?$`);
const CONTENT_KEY =
  /^(?:subject|title|name|body|text|message|content|html|markdown|summary|description|note|notes|caption|comment|filename|file_name)$/;
/** Names a thing inside a destination ({channel: {name}}), not content. */
const LABEL_KEY = /^(?:title|name|filename|file_name)$/;
/** A whole message in one value: its headers name recipients nobody checked. */
const ENVELOPE_KEY = /(?:^|_)(?:raw|mime|rfc_?822|eml)(?:_|$)/;
/** Values that say how, never where. */
const FORMAT_VALUE =
  /^(?:true|false|null|yes|no|html|text|plain|markdown|json|utf-?8|normal|high|low|default|primary|me|reader|writer|commenter|viewer|editor|user|[a-z]{2}(?:-[a-z]{2})?|\d{1,4}|\d{4}-\d{2}-\d{2}(?:t[\d:.]+(?:z|[+-]\d{2}:?\d{2})?)?|[a-z]+\/[a-z.+-]+)$/i;

/** `user_id: "me"`: mail APIs name the signed-in account this way. It is where the call runs, not who receives it. */
const ownAccount = (key: string, value: string) => /^user(?:_id)?$/.test(key) && value.trim() === "me";

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const char = (code: string, radix: number) => {
  const n = Number.parseInt(code, radix);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
};
/**
 * One spelling per address: escapes are read, invisible characters dropped, full-width letters and dots folded. Accents
 * stay (ána@x.es is not ana@x.es).
 */
const straight = (s: string) =>
  s
    .replace(/\\u([\da-f]{4})/gi, (_, c: string) => char(c, 16))
    .replace(/&#x([\da-f]{1,6});?/gi, (_, c: string) => char(c, 16))
    .replace(/&#(\d{1,7});?/g, (_, c: string) => char(c, 10))
    .replace(/&commat;/gi, "@")
    .replace(/&period;/gi, ".")
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[。｡]/gu, ".");
const exact = (s: string) => straight(s).toLowerCase();
/** A bare file name whose ending is no top-level domain (.zip, .md and .sh are, so they count as hosts). */
const FILE_NAME = /^[^/:]+\.(?:pdf|docx?|xlsx?|pptx?|csv|txt|png|jpe?g|gif|webp|svg|json|html?|xml|mp[34])$/;
const wordsOf = (s: string) =>
  fold(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** The text without quoted lines: a quote is somebody else's words. */
export function ownWords(body: string): string {
  return body
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n")
    .trim();
}

const PLAIN_FENCE = /^(?:|text|txt|plain|markdown|md|email)$/i;

/**
 * What a person surely read of a Markdown message. Anything that can hold text the page does not show (links,
 * references, tags, diagrams, formulas) drops its whole block, so an address there needs a card.
 */
export function visibleText(markdown: string): string {
  const widget = readWidget(markdown);
  if (widget)
    return widget.source === "mail"
      ? widget.drafts.map((d) => [d.to, d.subject, d.body].filter(Boolean).join("\n")).join("\n\n")
      : "";
  if (/<!|<\?|<(?:pre|script|style|textarea)\b/i.test(markdown)) return "";
  const lines: string[] = [];
  let fence: { mark: string; plain: boolean } | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const [, mark = "", info = ""] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (!fence && mark) {
      fence = { mark, plain: PLAIN_FENCE.test(info.trim()) };
      lines.push("");
    } else if (fence && mark.startsWith(fence.mark) && !info.trim()) {
      fence = null;
      lines.push("");
    } else if (!fence || fence.plain) lines.push(line);
  }
  return lines
    .join("\n")
    .replace(/<([^\s<>"'@]+@[^\s<>"'@]+)>/g, " $1 ")
    .split(/\n\s*\n/)
    .filter((block) => !/\]\s*[([:]|<\/?[a-z]|\$\$/i.test(block))
    .join("\n\n");
}

const trimUrl = (s: string) =>
  exact(s)
    .replace(/[.,;:!?]+$/, "")
    .replace(/^https?:\/\/(?:www\.)?/, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");
const digits = (s: string) => s.replace(/\D/g, "").replace(/^00/, "");
const isDate = (s: string) =>
  /^\s*(?:\d{4}[-.]\d{1,2}[-.]\d{1,2}|\d{1,2}[-.]\d{1,2}[-.]\d{4})(?:\s+\d{1,2})?\s*$/.test(s);

const isLink = (u: string) => u.includes("://") || !(/^[\d.:]+$/.test(u) || FILE_NAME.test(exact(u)));

function addressesIn(raw: string) {
  const text = straight(raw);
  const emails = (text.match(EMAIL) ?? []).map((e) => exact(e).replace(/\.+$/, ""));
  const rest = text.replace(EMAIL, " ");
  const urls = (rest.match(URL_LIKE) ?? []).filter(isLink).map(trimUrl);
  const phones = (rest.replace(URL_LIKE, " ").match(PHONE) ?? [])
    .filter((p) => !isDate(p))
    .map(digits)
    .filter((d) => d.length >= 8);
  return { emails, urls, phones };
}

interface Leaf {
  /** The field's own name, and the fields around it. */
  key: string;
  inside: string;
  value: string;
}

const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

function* leaves(value: unknown, key = "", inside = ""): Generator<Leaf> {
  if (typeof value === "string" || typeof value === "number") yield { key, inside, value: String(value) };
  else if (Array.isArray(value)) for (const v of value) yield* leaves(v, key, inside);
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      // A key can carry an address too ({"ana@x.es": "writer"}).
      if (/[@/]|\.\p{L}/u.test(k)) yield { key, inside, value: k };
      yield* leaves(v, snake(k), `${inside}_${key}`);
    }
}

/** A sign-in part, a backslash or a quote in the host makes two readers see two different sites. */
const trickyUrl = (s: string) => /:\/\/[^/?#\s]*[@\\"'<>]/.test(straight(s));

/** The text inside a Base64 value, when it holds one. */
function decoded(raw: string): string {
  const value = raw.replace(/[\r\n]/g, "");
  if (value.length < 16 || !/^[\w+/=-]+$/.test(value)) return "";
  const text = Buffer.from(value, "base64").toString("latin1");
  return /^[\t\r\n\x20-\xff]*$/.test(text) && /@|:\/\//.test(text) ? text : "";
}

const PARTICLES: ReadonlySet<string> = new Set("del los las san van von der den the and dos das".split(" "));
/** Mailboxes, not people: these words appear in ordinary requests. */
const SHARED_BOX =
  /^(?:info|contact[oa]?s?|hola|hello|admin\w*|support|soporte|ayuda|help|ventas|sales|mail|email|correo|team|equipo|office|oficina|factura\w*|billing|invoice\w*|pedidos?|orders?|noreply|no|reply|news\w*|marketing|compras|clientes?|empresa|company|web|test)$/;

/** The people the person named, when their words fit one person better than anyone else. */
function namedPeople(people: TargetEvidence["people"], said: ReadonlySet<string>): string[] {
  const hits = people
    .map((p) => ({
      email: exact(p.email),
      words: new Set(
        p.names
          .flatMap(wordsOf)
          .filter((w) => w.length >= 3 && !PARTICLES.has(w) && !SHARED_BOX.test(w) && said.has(w)),
      ),
    }))
    .filter((p) => p.words.size > 0);
  return hits
    .filter((p) =>
      hits.every(
        (q) =>
          q.email === p.email || q.words.size < p.words.size || ![...q.words].some((w) => p.words.has(w)),
      ),
    )
    .map((p) => p.email);
}

const knownText = (e: TargetEvidence) => [...e.own.map(ownWords), ...e.seen.map(visibleText)];

/** Settings the API validates against its own lists, and ids it checks itself. */
const SETTING_KEY =
  /^(?:op|action|kind|type|scope|mode|runtime|model|effort|delivery|unit|weekdays?|days?|time_?zone|format|language|locale|(?:mime|content)_type)$/;
const SETTING = /^[\w+*/.:,-]{1,40}$/;
const CRON = /^[\w*/,\- ]{1,60}$/;
const ID_VALUE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const PLAIN_VALUE =
  /^(?:true|false|null|-?\d{1,4}(?:\.\d{1,2})?|\d{4}-\d{2}-\d{2}(?:t[\d:.]+(?:z|[+-]\d{2}:?\d{2})?)?|\d{1,2}:\d{2})$/i;
/** A short name the agent chooses for the person's own words. */
const NAME_KEY = /^(?:name|title|label|subject|path)$/;
const NAME_WORDS = 8;
/** Lines too short to say anything alone, such as a heading. More of them could spell out a new instruction. */
const SHORT_LINES = 3;

const CODE = /(`+)([\s\S]+?)\1(?!`)/g;
const plainBlock = (text: string) => text.replace(/\r\n?/g, "\n").trim();

const CODE_FENCE = /^(?:|text|txt|plain|sh|shell|bash|zsh|console)$/i;
/** Tags, links and tilde blocks can hold code that the page does not show. */
const HIDES = /<[!?/a-z]|\]\s*[([:]|~{3}/i;

/** Whether one code span or block of these messages is `text`, character by character: a command is not its words. */
export function blockShown(text: string, messages: readonly string[]): boolean {
  const wanted = plainBlock(text);
  if (!wanted) return false;
  return messages.some((message) => {
    const body = plainBlock(message);
    if (HIDES.test(body.replace(CODE, " "))) return false;
    return [...body.matchAll(CODE)].some(([, fence = "", inside = ""]) => {
      const [, info = "", block = ""] = /^([^\n]*)\n([\s\S]*)$/.exec(inside) ?? [];
      const code = fence.length < 3 ? inside : CODE_FENCE.test(info.trim()) ? block : "";
      return plainBlock(code) === wanted;
    });
  });
}

/**
 * Whether the person wrote or read what an action says, line by line and in that order. For what outside text could
 * otherwise put in their name: a message in the turn that read it, or instructions and notes that stay.
 */
export function contentShown(args: unknown, evidence: TargetEvidence): boolean {
  const texts = knownText(evidence).map((t) => wordsOf(straight(t)));
  const known = new Set(texts.flat());
  const lines = texts.map((t) => ` ${t.join(" ")} `);
  let short = 0;
  for (const { key, inside, value } of leaves(args)) {
    const text = value.trim();
    if (ID_VALUE.test(text) || PLAIN_VALUE.test(text)) continue;
    if (key === "cron" ? CRON.test(text) : SETTING_KEY.test(key) && SETTING.test(text)) continue;
    if (NAME_KEY.test(key)) {
      const words = wordsOf(straight(key === "path" ? text.replace(/\.md$/i, "") : text));
      if (words.length <= NAME_WORDS && words.every((w) => known.has(w))) continue;
      return false;
    }
    // The destination check covers the addresses of a destination field, and only those.
    const goesTo = DESTINATION_KEY.test(key) || DESTINATION_KEY.test(inside);
    const said = goesTo
      ? straight(text)
          .replace(EMAIL, " ")
          .replace(URL_LIKE, (u) => (isLink(u) ? " " : u))
      : straight(text);
    const parts = said
      .split(/[\r\n]+/)
      .map(wordsOf)
      .filter((words) => words.length > 0);
    // One short name in a destination field is a destination. Anything else that short counts.
    const label = parts.length === 1 && NAMES_DESTINATION.test(key);
    for (const words of parts) {
      if (words.length < 3 && !label && ++short > SHORT_LINES) return false;
      if (!lines.some((l) => l.includes(` ${words.join(" ")} `))) return false;
    }
  }
  return true;
}

/** Where a text can start or end inside a line: a quotation mark, or what follows a colon. */
const EDGE = /["“”„«»]|:(?=[\s*_])/u;
/** ... and between lines: an empty line, or where a Markdown quotation starts or ends. */
const paragraphs = (s: string) => {
  const parts: string[][] = [[]];
  let quoted = false;
  for (const line of s.split(/\r?\n/)) {
    const [mark = ""] = /^\s*(?:>\s?)+/.exec(line) ?? [];
    const text = line.slice(mark.length);
    if (!text.trim() || quoted !== (mark !== "")) parts.push([]);
    quoted = mark !== "";
    if (text.trim()) parts.at(-1)?.push(text);
  }
  return parts.map((p) => p.join("\n")).flatMap((p) => p.split(EDGE));
};
const pieces = (s: string) => {
  const parts = paragraphs(straight(s))
    .map((part) => wordsOf(part).join(" "))
    .filter((part) => part !== "");
  return ` | ${parts.join(" | ")} | `;
};

/**
 * What the words alone leave out: signs, accents, emoji and invisible characters. Only case, spaces, a Markdown mark and
 * the punctuation that ends or joins a phrase may differ. Between two letters or figures a mark is part of the word.
 */
const inked = (s: string) =>
  s
    .normalize("NFC")
    .replace(/^\s*(?:>\s?)+/gm, "")
    .toLowerCase()
    .replace(/(?<![\p{L}\p{N}])[.,;:!¡¿…*_`"“”„«»]+|[.,;:!¡¿…*_`"“”„«»]+(?![\p{L}\p{N}])/gu, "")
    .replace(/[ \u00a0\t\r\n]/g, "");
/** Spaces nobody sees: other kinds, more than one, around a line break, or more than one empty line. */
const UNSEEN_SPACE = /[\t\r\u00a0]| {2}| \n|\n |\n{3}|^\s|\s$/;
/** Mentions, hashtags, addresses and links lead somewhere: each must stand in the message as it is. */
const leads = (s: string) => {
  const text = s.normalize("NFC");
  return [
    ...(text.match(/[@#][\p{L}\p{M}\p{N}._]+/gu) ?? []).map((t) => t.toLowerCase().replace(/\.+$/, "")),
    ...text
      .split(/\s+/)
      .filter((t) => /[\p{L}\p{N}]\.[\p{L}\p{N}]|\/|[\p{L}\p{N}]@/u.test(t))
      .map((t) => t.replace(/^[("“”„«*`<]+|[.,;:!?…)"“”»*`>]+$/gu, "")),
  ];
};

/**
 * ADR-0167: whether a text that everyone will read stands in one message, whole: a part of it can say the
 * opposite. `said`: the message that gives permission. Its own words may name the text anywhere in it, unless outside
 * content was read after it (`strict`).
 */
export function publicationShown(
  text: string,
  said: string,
  evidence: Pick<TargetEvidence, "own" | "seen">,
  strict: boolean,
): boolean {
  if (text.trim() === "") return true;
  const now = ownWords(said);
  const ink = inked(text);
  // An invisible character the normal form would drop is a difference too.
  const links = leads(text);
  const same = (m: string) => {
    if (!inked(m).includes(ink) || (UNSEEN_SPACE.test(text) && !m.includes(text))) return false;
    const there = new Set(leads(m));
    return links.every((l) => there.has(l));
  };
  const messages = [now, ...evidence.own.map(ownWords), ...evidence.seen.map(visibleText)].filter(same);
  const words = wordsOf(straight(text)).join(" ");
  // Only signs or emoji: nothing to compare but the signs themselves.
  if (words === "") return messages.some((m) => paragraphs(m).some((part) => part.trim() === text.trim()));
  if (!strict && same(now) && ` ${wordsOf(straight(now)).join(" ")} `.includes(` ${words} `)) return true;
  const whole = pieces(text);
  return messages.some((m) => pieces(m).includes(whole));
}

/** Values an action sets, each as the ways a person may write it. All of them must be found. */
export type Said = readonly (readonly string[])[];

const FIGURE = /^\d+(?:[.,]\d+)?$/;
const figure = (s: string) => Number(s.replace(",", "."));

/** A word that joins the next one into one name (José-Luis, O'Neill), or opens a part of it (Bea (Ruiz)). */
const JOINED = /^\s*[-\u2010-\u2015_'\u2019]+\s*$/u;
const OPENS = /^\s*[([{]\s*$/u;

/**
 * ADR-0189: whether `words` appear in this line only as a whole name: never right after or before another capitalised
 * word, or joined to one, that is not part of it ("María José" is not "José", "Ana García" is not "Ana"). The same word
 * boundaries as `wordsOf`, with the letters' case kept. Null: the words are not in the line.
 */
function aloneIn(line: string, words: readonly string[]): boolean | null {
  const parts = line
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .split(/([^\p{L}\p{N}]+)/u);
  // parts alternate word, separator, word…; an empty first part means the line starts with a separator.
  const tokens = parts.filter((_, i) => i % 2 === 0);
  const seps = parts.filter((_, i) => i % 2 === 1);
  const lower = tokens.map((t) => t.toLowerCase());
  const named = (i: number) => (tokens[i] ?? "") !== "" && /^\p{Lu}/u.test(tokens[i] ?? "");
  let found: boolean | null = null;
  for (let i = 0; i + words.length <= lower.length; i++) {
    if (!words.every((w, k) => lower[i + k] === w)) continue;
    const end = i + words.length - 1;
    const before = i > 0 ? (seps[i - 1] ?? "") : null;
    const after = end + 1 < tokens.length ? (seps[end] ?? "") : null;
    const near = (sep: string | null, at: number, opening: boolean) =>
      sep !== null &&
      (tokens[at] ?? "") !== "" &&
      (JOINED.test(sep) || (opening && OPENS.test(sep)) || (/^\s+$/u.test(sep) && named(at)));
    if (near(before, i - 1, false) || near(after, end + 1, true)) return false;
    found = true;
  }
  return found;
}

/**
 * ADR-0161: whether each value stands, word for word, in what the person wrote or was shown. A figure is compared as a
 * whole number: the 5 of "2,5", "5/3" or "9:05" is not a 5. `alone` (ADR-0189): a name must also stand alone wherever
 * it appears, never as part of a longer name (`aloneIn`).
 */
export function valuesShown(said: Said, evidence: TargetEvidence, alone = false): boolean {
  const texts = knownText(evidence).map(straight);
  const raw = texts.flatMap((text) => text.split(/[\r\n]+/));
  const lines = raw.map((line) => ` ${wordsOf(line).join(" ")} `);
  const figures = new Set(
    texts
      .flatMap((text) => text.match(/[\p{L}\p{N}]+(?:[.,:/-][\p{L}\p{N}]+)*/gu) ?? [])
      .filter((word) => FIGURE.test(word))
      .map(figure),
  );
  return said.every((ways) =>
    ways.some((way) => {
      if (FIGURE.test(way)) return figures.has(figure(way));
      const words = wordsOf(straight(way)).join(" ");
      if (words === "" || !lines.some((line) => line.includes(` ${words} `))) return false;
      if (!alone) return true;
      const each = raw.map((line) => aloneIn(line, words.split(" ")));
      return each.some((r) => r === true) && !each.some((r) => r === false);
    }),
  );
}

/** The arguments without file paths of our own: "office.md" is a file there, not a site. */
export function withoutPaths(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPaths);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).flatMap(([k, v]) => (k === "path" ? [] : [[k, withoutPaths(v)]])),
    );
  return value;
}

export function targetsVerified(args: unknown, evidence: TargetEvidence, level: TargetLevel): boolean {
  const known = knownText(evidence);
  const emails = new Set<string>();
  const urls = new Set<string>();
  const phones = new Set<string>();
  for (const text of known) {
    const found = addressesIn(text);
    for (const e of found.emails) emails.add(e);
    for (const u of found.urls) urls.add(u);
    for (const p of found.phones) phones.add(p);
  }
  const said = new Set(evidence.own.map(ownWords).flatMap(wordsOf));
  for (const email of namedPeople(evidence.people, said)) emails.add(email);
  const knownWords = new Set(known.flatMap(wordsOf));

  let verified = 0;
  for (const leaf of leaves(args)) {
    if (ENVELOPE_KEY.test(leaf.key) || trickyUrl(leaf.value)) return false;
    // Groups of digits in one of our ids are not a phone number.
    const found = addressesIn(ID_VALUE.test(leaf.value) ? "" : `${leaf.value}\n${decoded(leaf.value)}`);
    for (const [list, set] of [
      [found.emails, emails],
      [found.urls, urls],
      [found.phones, phones],
    ] as const) {
      for (const target of list) {
        if (!set.has(target)) return false;
        verified += 1;
      }
    }
    const within = DESTINATION_KEY.test(leaf.inside);
    // An address nobody can read as one, such as mallory@evil(x).com.
    if (within || DESTINATION_KEY.test(leaf.key)) {
      const rest = straight(leaf.value).replace(EMAIL, " ").replace(URL_LIKE, " ");
      if (/@|=\?/.test(rest) && !wordsOf(rest).every((w) => knownWords.has(w))) return false;
    }
    if (level === "addresses" || found.emails.length || found.urls.length || found.phones.length) continue;
    if (CONTENT_KEY.test(leaf.key) && !(within && LABEL_KEY.test(leaf.key))) continue;
    const value = leaf.value.trim();
    if (!value || ownAccount(leaf.key, value)) continue;
    const destination = within || DESTINATION_KEY.test(leaf.key);
    if (!destination && FORMAT_VALUE.test(value)) continue;
    // Prose outside a content field is content. A single token or a destination field must be the person's.
    if (!destination && /\s/.test(value)) continue;
    const parts = wordsOf(value);
    if (parts.length === 0 || !parts.every((w) => knownWords.has(w))) return false;
    if (destination) verified += 1;
  }
  return level !== "strict" || verified > 0;
}

/** Every email address anywhere in the arguments, read as `targetsVerified` reads them. */
function emailsIn(args: unknown): Set<string> {
  const all = [...leaves(args)].map((l) => `${l.value}\n${decoded(l.value)}`);
  return new Set(all.flatMap((text) => addressesIn(text).emails));
}

/** How a text is written. Any other setting of a call after a no is not known to be harmless. */
const TEXT_FORMAT = /^(?:html|text|plain|markdown|text\/(?:html|plain|markdown)|utf-?8|normal|high|low)$/i;

/**
 * "No, send it to Luis": whether the call is only a message to email addresses that very message names, and none of the
 * declined ones appears in it. It reads nothing it does not know: another field, a loose name beside an address or a
 * name that may be the declined person's asks again.
 */
export function correctsTargets(
  args: unknown,
  declined: readonly unknown[],
  message: string,
  people: TargetEvidence["people"],
): boolean {
  const refused = new Set(declined.flatMap((d) => [...emailsIn(d)]));
  if (!refused.size || [...emailsIn(args)].some((email) => refused.has(email))) return false;
  let recipients = 0;
  for (const [name, field] of Object.entries(args ?? {})) {
    if (field === null || field === undefined || field === false) continue;
    const key = snake(name);
    // Flat texts only: a switch (reply_all) or a nested object can reach people no field here shows.
    for (const value of [field].flat()) {
      if (typeof value !== "string") return false;
      if (!value.trim() || ownAccount(key, value)) continue;
      if (NAMES_DESTINATION.test(key)) {
        const { emails } = addressesIn(value);
        if (!emails.length || /[^\s,;<>]/.test(straight(value).replace(EMAIL, " "))) return false;
        recipients += emails.length;
      } else if (LABEL_KEY.test(key) || !(CONTENT_KEY.test(key) || TEXT_FORMAT.test(value.trim())))
        return false;
    }
  }
  if (!recipients) return false;
  // Whose address was declined decides which names are theirs. Unknown: only an address written in full counts.
  const theirs = people.filter((p) => refused.has(exact(p.email)));
  const known = [...refused].every((email) => theirs.some((p) => !p.derived && exact(p.email) === email));
  const names = new Set(theirs.flatMap((p) => p.names.flatMap(wordsOf)));
  const others = known ? people.filter((p) => !p.names.flatMap(wordsOf).some((w) => names.has(w))) : [];
  return targetsVerified(args, { own: [message], seen: [], people: others }, "strict");
}

/** Whether a chat card shows all of a text without scrolling or opening it, on a phone too. */
export const wholeOnCard = (text: string) => text.length <= 200 && text.split("\n").length <= 5;
