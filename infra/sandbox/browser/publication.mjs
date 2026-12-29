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

/** The spaces a page lays its text out with. Any other kind, and any invisible character, counts as text. */
const SPACE = /[ \u00a0\t\r\n]/;
/** An editor keeps one of these for its cursor: on an empty line, or at an end of the text. */
const CURSOR = /^[\u200b\ufeff]$/gm;
const CURSOR_AT_END = /^[\u200b\ufeff]|[\u200b\ufeff]$/g;
const clean = (s) =>
  s
    .normalize("NFC")
    .replace(CURSOR, "")
    .replace(CURSOR_AT_END, "")
    // Asks for the drawing of the emoji before it: a site adds it and drops it. Anywhere else it is hidden text.
    .replace(/(?<=\p{Extended_Pictographic})\ufe0f(?!\ufe0f)|(?<=[0-9#*])\ufe0f(?=\u20e3)/gu, "");

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
/**
 * The characters as a person sees them, each with the space before it, and the space that is left (`end`). An emoji is
 * whole, with all it holds. A figure in a box is a figure: without it the text says something else.
 */
const signs = (s) => {
  const list = [];
  let gap = "";
  for (const { segment } of graphemes.segment(s)) {
    if ([...segment].every((c) => SPACE.test(c))) gap += segment;
    else {
      list.push({
        is: segment,
        gap,
        emoji: /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(segment),
      });
      gap = "";
    }
  }
  return { list, end: gap };
};
/** The same space: a line break may be drawn as two, or as a space in a field of one line. Nothing else may grow. */
const sameGap = (has, want) =>
  want === ""
    ? has === ""
    : has !== "" &&
      (want.includes("\n")
        ? has.length <= 2 * want.length
        : has.length <= want.length && !/[\t\r\n]/.test(has));

/** The approved text in its order, from which a site may only have lost whole emoji: it can draw them as pictures. */
function matches(value, approved) {
  const { list: want } = signs(approved);
  const { list: have, end } = signs(value);
  // An editor ends its text with a line break or two.
  if (want.length === 0 || end.length > 2 || (have[0]?.gap.length ?? 0) > 2) return false;
  const mayLose = want.some((w) => !w.emoji);
  let at = 0;
  let gap = "";
  for (const w of want) {
    gap += w.gap;
    const h = have[at];
    if (h?.is === w.is && (at === 0 || sameGap(h.gap, gap))) {
      at += 1;
      gap = "";
    } else if (!w.emoji || !mayLose) return false;
  }
  return at === have.length;
}

/**
 * An answer often starts with the name of the person it answers, written by the site. `named`: the site wrote it, after
 * the approved press on Reply. Any other name in front is one that nobody approved.
 */
const MENTION = /^[ \u00a0\n]*@[\p{L}\p{N}._]{1,60}(?:[ \u00a0\n]|$)/u;
/** Nothing in it but, at most, that name. */
export const unwritten = (s, named = true) =>
  signs(named ? clean(s).replace(MENTION, "") : clean(s)).list.length === 0;

/** Whether a field holds the whole approved text, after that name or not. */
export function holds(value, approved, named = true) {
  const [has, text] = [clean(value), clean(approved)];
  return matches(has, text) || (named && MENTION.test(has) && matches(has.replace(MENTION, ""), text));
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
