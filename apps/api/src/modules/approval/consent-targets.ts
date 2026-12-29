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
  people: readonly { email: string; names: readonly string[] }[];
}

/**
 * `addresses`: every email address, link, host and phone number. `strict` adds destination fields and ids, and needs
 * at least one destination the person named.
 */
export type TargetLevel = "addresses" | "strict";

const EMAIL = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;
const URL_LIKE =
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s<>"'`)\]}]+|\b(?:[\p{L}\p{N}-]+\.)+(?:\p{L}{2,24})(?::\d+)?(?:\/[^\s<>"'`)\]}]*)?/giu;
const PHONE = /(?<![\p{L}\p{N}])\+?\d[\d ().-]{6,18}\d(?![\p{L}\p{N}])/gu;
const DESTINATION_KEY =
  /(?:^|_)(?:to|cc|bcc|recipients?|destination|target|emails?|address(?:es)?|channels?|domain|url|link|host|webhook|phone|contacts?|audience|attendees?|invitees?|guests?|users?|members?|groups?|chat|room|folder|parent)(?:_|$)/;
const CONTENT_KEY =
  /^(?:subject|title|name|body|text|message|content|html|markdown|summary|description|note|notes|caption|comment|filename|file_name)$/;
/** Values that say how, never where. */
const FORMAT_VALUE =
  /^(?:true|false|null|yes|no|html|text|plain|markdown|json|utf-?8|normal|high|low|default|primary|me|reader|writer|commenter|viewer|editor|user|anyone|[a-z]{2}(?:-[a-z]{2})?|\d{1,4}|\d{4}-\d{2}-\d{2}(?:t[\d:.]+(?:z|[+-]\d{2}:?\d{2})?)?|[a-z]+\/[a-z.+-]+)$/i;

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
/** Addresses keep their accents: ána@x.es is not ana@x.es. */
const exact = (s: string) => s.normalize("NFC").toLowerCase();
/** File endings that are not top-level domains (.zip, .md and .sh are, so they count as hosts). */
const FILE_NAME = /\.(?:pdf|docx?|xlsx?|pptx?|csv|txt|png|jpe?g|gif|webp|svg|json|html?|xml|mp[34])$/;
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

/** What a person reads of a Markdown message: no link destinations, reference definitions, comments or tags. */
function visibleText(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/^\s*\[[^\]]+\]:.*$/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1 ")
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1 ")
    .replace(/<\/?[a-z][^>]*>/gi, " ");
}

const trimUrl = (s: string) =>
  exact(s)
    .replace(/[.,;:!?]+$/, "")
    .replace(/^https?:\/\/(?:www\.)?/, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");
const digits = (s: string) => s.replace(/\D/g, "").replace(/^00/, "");
const isDate = (s: string) => /^\s*(?:\d{4}[-.]\d{1,2}[-.]\d{1,2}|\d{1,2}[-.]\d{1,2}[-.]\d{4})/.test(s);

function addressesIn(text: string) {
  const emails = (text.match(EMAIL) ?? []).map((e) => exact(e).replace(/\.+$/, ""));
  const rest = text.replace(EMAIL, " ");
  const urls = (rest.match(URL_LIKE) ?? [])
    .filter((u) => u.includes("://") || !(/^[\d.:]+$/.test(u) || FILE_NAME.test(exact(u))))
    .map(trimUrl);
  const phones = (rest.replace(URL_LIKE, " ").match(PHONE) ?? [])
    .filter((p) => !isDate(p))
    .map(digits)
    .filter((d) => d.length >= 8);
  return { emails, urls, phones };
}

function* leaves(value: unknown, key = ""): Generator<{ key: string; value: string }> {
  if (typeof value === "string" || typeof value === "number") yield { key, value: String(value) };
  else if (Array.isArray(value)) for (const v of value) yield* leaves(v, key);
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      // A key can carry an address too ({"ana@x.es": "writer"}).
      if (/[@/]|\.\p{L}/u.test(k)) yield { key, value: k };
      yield* leaves(v, k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());
    }
}

export function targetsVerified(args: unknown, evidence: TargetEvidence, level: TargetLevel): boolean {
  const own = evidence.own.map(ownWords);
  const known = [...own, ...evidence.seen.map(visibleText)];
  const emails = new Set<string>();
  const urls = new Set<string>();
  const phones = new Set<string>();
  for (const text of known) {
    const found = addressesIn(text);
    for (const e of found.emails) emails.add(e);
    for (const u of found.urls) urls.add(u);
    for (const p of found.phones) phones.add(p);
  }
  const said = new Set(own.flatMap(wordsOf));
  const named = (names: readonly string[]) =>
    names.some((n) => wordsOf(n).some((w) => w.length >= 3 && said.has(w)));
  for (const p of evidence.people) if (named(p.names)) emails.add(exact(p.email));
  const knownWords = new Set(known.flatMap(wordsOf));

  let verified = 0;
  for (const leaf of leaves(args)) {
    const found = addressesIn(leaf.value);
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
    if (level !== "strict" || found.emails.length || found.urls.length || found.phones.length) continue;
    if (CONTENT_KEY.test(leaf.key)) continue;
    const value = leaf.value.trim();
    if (!value) continue;
    const destination = DESTINATION_KEY.test(leaf.key);
    if (!destination && FORMAT_VALUE.test(value)) continue;
    // Prose outside a content field is content. A single token or a destination field must be the person's.
    if (!destination && /\s/.test(value)) continue;
    const parts = wordsOf(value);
    if (parts.length === 0 || !parts.every((w) => knownWords.has(w))) return false;
    if (destination) verified += 1;
  }
  return level === "addresses" || verified > 0;
}
