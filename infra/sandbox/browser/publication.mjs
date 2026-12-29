// ADR-0167: before a step that carries out an approved publication, the page is read once more. What it is about to send
// is in its text fields, so none of them may hold anything but the approved text, and the step that sends needs all of it
// in the same composer. The values stay in the agent: the caller only learns yes or no.

/**
 * Runs in the isolated world, as a function of the element about to be clicked (or of the document): what every visible
 * text field of the page holds, a search box aside, and whether it is in the same composer as the element.
 */
export function writtenIn() {
  const NOT_TEXT =
    /^(button|checkbox|radio|submit|reset|file|image|range|color|hidden|password|search|date|time|month|week|datetime-local)$/;
  // Through shadow roots, which `closest` stops at.
  const within = (el, selector) => {
    for (let e = el; e; e = e.getRootNode().host) {
      const found = e.closest?.(selector);
      if (found) return found;
    }
    return null;
  };
  const place = (el) => ({
    el,
    dialog: within(el, 'dialog, [role="dialog"], [role="alertdialog"]'),
    form: within(el, 'form, [role="form"]'),
    entry: within(el, 'article, [role="article"], li, [role="listitem"]'),
  });
  const up = (el) => el.parentElement ?? el.getRootNode().host ?? null;
  /** The smallest part of the page that holds both is a composer, not the page or its feed. */
  const together = (a, b) => {
    const over = new Set();
    for (let e = a; e; e = up(e)) over.add(e);
    for (let e = b; e; e = up(e))
      if (over.has(e)) return !e.matches('html, body, main, [role="main"], [role="feed"]');
    return false;
  };
  /** A dialog holds one composer. Outside of one, the button must be in the field's own form and entry of the feed. */
  const near = (a, b) =>
    a.dialog !== null || b.dialog !== null
      ? a.dialog === b.dialog && (a.form === b.form || a.form === null || b.form === null)
      : a.form === b.form && a.entry === b.entry && together(a.el, b.el);
  const here = this?.nodeType === 1 ? place(this) : null;
  const out = [];
  const visit = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) visit(el.shadowRoot);
      const role = (el.getAttribute("role") || "").toLowerCase();
      // Only the outermost editable element: its text holds that of the ones inside.
      const editable = el.isContentEditable && !el.parentElement?.isContentEditable;
      const field =
        el.localName === "textarea" ||
        (el.localName === "input" && !NOT_TEXT.test(String(el.type || "text").toLowerCase()));
      if (!editable && !field) continue;
      if (
        role === "searchbox" ||
        role === "search" ||
        el.closest('[role="search"], form[action*="search" i]')
      )
        continue;
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2 || !el.checkVisibility({ visibilityProperty: true })) continue;
      out.push({
        text: String(field ? el.value : el.innerText).slice(0, 20_000),
        near: here !== null && near(here, place(el)),
      });
    }
  };
  visit(document);
  return { fields: out.slice(0, 201), inComposer: !!(here?.dialog || here?.form) };
}

/** Runs on the button about to be clicked, and after it: whether it can be pressed, and whether it is still there. */
export function buttonNow() {
  const there = this.isConnected && this.checkVisibility({ visibilityProperty: true });
  return { there, off: this.disabled === true || this.getAttribute("aria-disabled") === "true" };
}

const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}/gu;
const PICTURE =
  /(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator})(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f|[\u{e0020}-\u{e007f}])*/gu;
/** A site leaves these around its text. Inside a word they would change it: a mention or a link ends there. */
const HIDDEN =
  /(?<=^|\s)(?:[\u200b\u200c\u200e\u200f\u2060]|\u200d)+|(?:[\u200b\u200c\u200e\u200f\u2060]|\u200d)+(?=\s|$)/gu;
/** A site breaks lines its own way and may draw an emoji as a picture. Where a word ends is part of the text. */
const bare = (s) =>
  s
    .normalize("NFC")
    .replace(PICTURE, "")
    .replace(/\u20e3|[\ufe00-\ufe0f]/gu, "")
    .replace(HIDDEN, "")
    .replace(/\s+/gu, " ")
    .trim();
/** The site may lose an emoji, but never have one that nobody approved. */
const addsEmoji = (value, approved) => {
  const known = new Set(approved.match(EMOJI));
  return (value.match(EMOJI) ?? []).some((e) => !known.has(e));
};

/**
 * An answer often starts with the name of the person it answers, written by the site. `named`: the site wrote it, after
 * the approved press on Reply. Any other name in front is one that nobody approved.
 */
const MENTION = /^\s*@[\p{L}\p{N}._]{1,60}(?:\s+|$)/u;
/** Nothing in it but, at most, that name. */
export const unwritten = (s, named = true) => (named ? s.replace(MENTION, "") : s).trim() === "";

/** Whether a field holds the whole approved text, after that name or not. */
export function holds(value, approved, named = true) {
  const text = bare(approved);
  if (addsEmoji(value, approved)) return false;
  // Only emoji, which a site may have drawn: compared as they are.
  if (text === "") return approved.trim() !== "" && value.trim() === approved.trim();
  return bare(value) === text || (named && bare(value.replace(MENTION, "")) === text);
}

/**
 * What the page is about to do with an approved publication. `blank`: nothing is written or attached. `ready`: the whole
 * text is in the composer of the element, with all the files. `null`: the page holds something else.
 *
 * @param {{ text: string, near: boolean }[]} fields
 * @param {{ text: string, files: string[] }} only
 * @param {ReadonlySet<string>} attached
 * @param {boolean} named
 */
export function composerState(fields, only, attached, named = true) {
  if (fields.length > 200) return null;
  if ([...attached].some((id) => !only.files.includes(id))) return null;
  if (!fields.every((f) => unwritten(f.text, named) || holds(f.text, only.text, named))) return null;
  if (attached.size === 0 && fields.every((f) => unwritten(f.text, named))) return "blank";
  const written = only.text.trim() === "" || fields.some((f) => f.near && holds(f.text, only.text, named));
  return written && only.files.every((id) => attached.has(id)) ? "ready" : "partial";
}
