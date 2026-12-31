/** U+2060: invisible, never a word break and never part of an address. */
const WORD_JOINER = "\u2060";

/**
 * Bare web and mail addresses that read as typed and are never links. GFM looks for them in the text once escapes are
 * resolved, so a backslash (`https\://`) does not stop it: the address itself has to be broken. It also keeps `@name`
 * from being a mention.
 */
export function unlinkAddresses(text: string): string {
  return text
    .replace(/:\/\//g, `:${WORD_JOINER}//`)
    .replace(/(www)\./gi, `$1${WORD_JOINER}.`)
    .replace(/(?<!\u2060)@(?!\u2060)/g, `@${WORD_JOINER}`);
}

/**
 * One line of outside text as inert Markdown: every character that starts a link, an image, emphasis, code,
 * strikethrough, HTML or an entity is backslash-escaped and no bare address is a link, so `[Reset your
 * password](https://…)` in a subject shows as typed. `#`, `!`, `|` and `{}` are left alone: mid-line (the text always
 * follows a prefix on one line) they format nothing.
 */
export function inertMarkdown(text: string): string {
  return unlinkAddresses(text.replace(/[\\`*_[\]()<>~&]/g, "\\$&"));
}
