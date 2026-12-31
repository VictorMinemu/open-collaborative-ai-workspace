// The sign-in card's hands on the page: the bot browser agent's part of ADR-0152 and ADR-0188. No dependencies.
//
// The bot reads the page's value-free snapshot, understands what it asks, and describes the person's card: which element
// is the username, which one to press. Nothing here understands a page. `installSignInWorld` runs in the agent's
// isolated world (world.mjs) of the TOP-LEVEL document only, where page scripts can neither see nor replace it, and
// proves what the bot said:
//   describe()  the elements it pointed at are text fields of this very document, with the page's own words for each and
//               the technical facts that make a field stricter than the bot said. Remembers them as one plan;
//   fill()      writes the person's values in the elements of that plan, only while this document's own origin is the
//               https origin the person saw. The check and the writes are one synchronous call inside the document, so no
//               navigation fits between them;
//   choose()    points at one option of that plan, while it still says the same;
//   asks()      whether the page still shows a password field, or a field of the last plan.
// The button is then clicked by the agent with a real mouse event at a hit-tested point, and proved again right before
// it (`ready`): the same words, no payment, no other data, still a button. Only a button, a link or a choice is ever
// pressed, and never one that is or holds a frame: what is inside is somebody else's (a robot check, a payment). A form
// with a robot check nobody answered is not sent either. The person does that step in the live view.
//
// Words only refuse: `secret()` keeps the BOT from typing in a field that looks like a password or a code, and hides what
// the person types there, and nothing that calls itself a robot check is pressed. They never decide what a card asks, and
// a page it does not recognise still gets its card.
//
// Text the page shows is untrusted: it goes to the person's card, quoted as the page's. Frames are never written.

/* c8 ignore start: runs in the browser's isolated world, covered by signin-form.test.mjs in a real Chromium. */
export function installSignInWorld() {
  if (globalThis.__ocwSignIn) return;

  // ---- the bot's own typing (`secret`): the only words here, and all they can do is refuse
  const LOGIN =
    /\b(log|sign)[\s-]?(in|on)\b|\blogin\b|\bsignin\b|\bsso\b|\bauth(enticat\w*|orize)?\b|iniciar? (de )?sesi[oó]n|inicia sesi[oó]n|\bacced(er|e|a)\b|\bacceso\b|\bentrar\b|identif[ií]c\w+|\bconnexion\b|se connecter|\banmeld\w+|\baccedi\b|\bentrar na\b/i;
  const LOGIN_PATH =
    /(^|[/._-])(login|log-in|signin|sign-in|sign_in|sso|auth|oauth2?|authorize|session\/new|acceso|acceder|identifier|challenge)([/._?-]|$)/i;
  const LOGIN_HOST = /^(login|signin|auth|accounts?|id|sso|identity|idp|secure)\./i;
  const CODE =
    /one.?time|\botp\b|\bmfa\b|\b2fa\b|\btotp\b|two.?factor|verification|verif(y|icar)|security code|auth(entication|enticator)? code|\bpasscode\b|\bcode\b|c[oó]digo|\btoken\b|bestätigungscode|\bcodice\b/i;
  const NOT_CODE =
    /zip|postal|country|area code|promo|coupon|discount|gift|referral|invit|descuento|cup[oó]n|pa[ií]s/i;
  const PASSWORD =
    /pass ?(word|phrase)|passwd|\bpwd\b|\bpass\b|contrase|\bclave\b|passwort|kennwort|mot de passe|\bsenha\b/i;
  const CAPTCHA = /captcha|not a robot|no soy un robot/i;
  const VERIFY =
    /verif|confirm (it.s|that it.s|your identity)|prove it.s you|two.?(factor|step)|2-step|second factor|choose how|select a method|how (do|would) you (want|like)|dos pasos|doble factor|comprueba|confirma (que eres|tu identidad)|elige (c[oó]mo|un m[eé]todo)|c[oó]mo quieres/i;
  const SENT =
    /sent|texted|emailed|code to|ending in|enter the|enviad|enviamos|mandad|terminad[oa] en|introduce|escribe el|[•*]{2,}/i;
  /**
   * A field only the person's card fills: a password, a one-time code or anything the page masks. A tracking code is
   * not one.
   */
  const SECRET_CODE =
    /one.?time|\botp\b|\bmfa\b|\b2fa\b|\btotp\b|verification code|(security|access|auth(entication|enticator)?|login|sign.?in|sms|text|phone|mobile|e-?mail|app|backup|recovery|\d.?digit) code|\bpasscode\b|c[oó]digo (de |por |del )?(verificaci[oó]n|seguridad|acceso|un solo uso|sms|correo|m[oó]vil|tel[eé]fono|respaldo|recuperaci[oó]n)/i;
  /** Words that hold "pass" or "clave" and are no password. */
  const NOT_PASSWORD =
    /\bpalabras? clave\b|\bclave (de )?(producto|art[ií]culo|pa[ií]s|p[uú]blica|sat)\b|\b(boarding|day|season|travel|bus|train|ski|parking|event|month(ly)?|week(ly)?) pass\b(?! ?(word|phrase|code))|\bpass (rate|type|number)\b/gi;
  const JUST_PIN = /^((enter|introduce|escribe) )?((the|your|el|tu) )?(\d.?(digit|d[ií]gitos) )?pin\W*$/i;
  /** One character of something the person knows ("the 3rd letter of your password"). */
  const oneCharacter = (el) =>
    el.localName === "select"
      ? Array.from(el.options).filter((o) => clip(o.text, 4).length === 1).length >= 9
      : el.maxLength === 1;
  /** Codes a page asks for that sign nobody in. */
  const OTHER_CODE =
    /track|seguimiento|order|pedido|product|sku|booking|reserva|flight|vuelo|colou?r|source|qr|bar.?code|error|status/i;

  // ---- reading an element

  const clip = (s, n) => {
    const t = String(s ?? "")
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const styleOf = (el) => getComputedStyle(el);
  // Through the prototypes, here and below: a control named `parentNode` or `action` hides the form's own property, in
  // this world too.
  const getter = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;
  const parentNode = getter(Node, "parentNode");
  const innerText = getter(HTMLElement, "innerText");
  const bodyOf = getter(Document, "body");
  const treeOf = (node) => Node.prototype.getRootNode.call(node);
  /** Closed shadow roots by their host: no script can enter one by itself, so the agent hands them over (`seeing`). */
  const closed = new WeakMap();
  const shadowRoot = getter(Element, "shadowRoot");
  const shadowOf = (el) => shadowRoot.call(el) ?? closed.get(el) ?? null;
  const found = DocumentFragment.prototype.querySelectorAll;
  const assignedSlot = getter(Element, "assignedSlot");
  /** What the slots of a closed shadow root show, read once a question (`seeing`). */
  let shown = new WeakMap();
  /** Where `node` is drawn when its parent draws a shadow root: the slot there that shows it. */
  const slotOf = (node, parent) => {
    if (!(node instanceof Element) || !(parent instanceof Element)) return null;
    const open = assignedSlot.call(node);
    const root = open ? null : closed.get(parent);
    if (!root) return open;
    if (!shown.has(root)) {
      const slots = Array.from(found.call(root, "slot"));
      shown.set(root, new Map(slots.flatMap((slot) => slot.assignedElements().map((el) => [el, slot]))));
    }
    return shown.get(root).get(node) ?? null;
  };
  /** What a node lies in as the page is drawn: the slot that shows it, and out of a shadow root its host. */
  const over = (node) => {
    if (node instanceof ShadowRoot) return node.host;
    const parent = parentNode.call(node);
    return slotOf(node, parent) ?? parent;
  };
  /** The element that `el` lies in, out of a shadow root too; null at the top. */
  const up = (el) => {
    const parent = over(el);
    return parent instanceof ShadowRoot ? parent.host : parent instanceof Element ? parent : null;
  };
  /** Something a person sees; `min` pixels a side. */
  const visible = (el, min = 2) => {
    if (!el?.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < min || r.height < min) return false;
    if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false;
    const cs = styleOf(el);
    if (cs.visibility !== "visible" || cs.display === "none") return false;
    for (let n = el; n; n = up(n)) {
      const s = styleOf(n);
      if (s.display === "none" || Number(s.opacity) < 0.05) return false;
      if (n.getAttribute("aria-hidden") === "true" || n.hasAttribute("inert")) return false;
    }
    return true;
  };
  const childrenOf = [Element, DocumentFragment, Document].map((type) => [type, getter(type, "children")]);
  const partsIn = (node) => childrenOf.find(([type]) => node instanceof type)[1].call(node);
  const walk = (root, out) => {
    const enter = (el) => {
      if (out.has(el)) return;
      out.add(el);
      walk(el, out);
    };
    const shadow = root instanceof Element ? shadowOf(root) : null;
    if (shadow) walk(shadow, out);
    if (root instanceof HTMLSlotElement) for (const el of root.assignedElements()) enter(el);
    for (const el of partsIn(root)) enter(el);
  };
  /** Everything in `root`, its own shadow root and what its slots show included, in the order it is drawn. */
  const all = (root = document) => {
    const out = new Set();
    walk(root, out);
    return [...out];
  };
  const contains = (parent, el) => {
    for (let n = el; n; n = over(n)) if (n === parent) return true;
    return false;
  };

  // ---- forms: which one something goes with, and all that goes with it. Every check below asks these.

  const elementsOf = getter(HTMLFormElement, "elements");
  const isForm = (el) => el instanceof HTMLFormElement;
  /** A component of the page's own. The browser says which form takes its value only through that form's `elements`. */
  const isComponent = (el) => el.localName.includes?.("-") === true;
  const ownForm = (el) => {
    if (!isComponent(el)) return isForm(el.form) ? el.form : null;
    const tree = treeOf(el);
    const forms = (tree === document ? Document : DocumentFragment).prototype.querySelectorAll;
    if (tree !== document && !(tree instanceof DocumentFragment)) return null;
    return (
      Array.from(forms.call(tree, "form")).find((f) => Array.from(elementsOf.call(f)).includes(el)) ?? null
    );
  };
  /** Sent by a form that lies behind another element's shadow root (`referenceTarget`): it can't be checked from here. */
  const indirect = (el) => !isForm(el) && !isComponent(el) && el.form instanceof Element && !isForm(el.form);
  /**
   * The forms `el` goes with, the nearest first: its own, and each one it lies in. The field of a component has none of
   * its own, and its value goes out with the form around the component.
   */
  const formsOf = (el) => {
    const forms = new Set();
    for (let n = el; n; n = up(n)) {
      const form = isForm(n) ? n : ownForm(n);
      if (form) forms.add(form);
    }
    return [...forms];
  };
  const formOf = (el) => formsOf(el)[0] ?? null;
  /** The controls the browser gives `form`, wherever they lie. Its `elements` leaves out the buttons made of an image. */
  const controlsOf = (form) => {
    const tree = treeOf(form);
    const listed = new Set(elementsOf.call(form));
    const every =
      tree === document ? Document : tree instanceof DocumentFragment ? DocumentFragment : Element;
    return Array.from(every.prototype.querySelectorAll.call(tree, "*")).filter(
      (el) => listed.has(el) || (!isForm(el) && el.form === form),
    );
  };
  /** All that goes with `form`: its controls, with what is in them, and everything drawn inside it. */
  const partsOf = (form) =>
    form ? [...new Set([...controlsOf(form).flatMap((el) => [el, ...all(el)]), ...all(form)])] : [];
  const byIds = (el, attr) =>
    (el.getAttribute(attr) ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => el.getRootNode().getElementById?.(id))
      .filter(Boolean);
  const textOf = (el) => clip(el.innerText ?? el.textContent, 400);
  const labelOf = (el) => {
    const own = [
      el.getAttribute("aria-label"),
      byIds(el, "aria-labelledby").map(textOf).join(" "),
      Array.from(el.labels ?? [])
        .map(textOf)
        .join(" "),
      el.getAttribute("placeholder"),
      el.getAttribute("title"),
    ];
    for (const s of own) if (clip(s, 80)) return clip(s, 80);
    return "";
  };
  const wordsOf = (el) =>
    [
      labelOf(el),
      el.getAttribute("name"),
      el.id,
      el.getAttribute("autocomplete"),
      el.getAttribute("placeholder"),
    ]
      .filter(Boolean)
      .join(" ");
  const buttonText = (el) =>
    clip(
      (el.localName === "input" ? el.value : el.innerText || el.textContent) ||
        el.getAttribute("aria-label") ||
        el.title,
      90,
    );
  const TEXT_TYPES = new Set(["text", "email", "tel", "number", "password"]);
  const isTextInput = (el) =>
    el?.localName === "input" &&
    // A type the browser does not know is a text field.
    TEXT_TYPES.has(el.type) &&
    !el.disabled;
  const autocomplete = (el) => (el.getAttribute("autocomplete") ?? "").toLowerCase();
  /** Words of a code, in a field the page does not mask. */
  const isCode = (el) => {
    const words = wordsOf(el);
    if (NOT_CODE.test(words) || CAPTCHA.test(words)) return false;
    if (/username|email/.test(autocomplete(el)) || el.type === "email") return false;
    return CODE.test(words);
  };

  /** The run of four or more one-character boxes `el` belongs to: one code. */
  const splitCode = (inputs, el) => {
    let run = [];
    for (const input of [...inputs, null]) {
      if (input?.maxLength === 1) run.push(input);
      else {
        if (run.length >= 4 && run.includes(el)) return run;
        run = [];
      }
    }
    return [];
  };
  const dialogOf = (el) => {
    for (let n = up(el); n; n = up(n)) {
      if (
        n.getAttribute("role") === "form" ||
        n.getAttribute("role") === "dialog" ||
        n.localName === "dialog"
      )
        return n;
    }
    return null;
  };
  const groupOf = (el) => formOf(el) ?? dialogOf(el) ?? document;

  /** Fields the page itself keeps secret, and the ones a card took a secret for: "show password" changes neither. */
  const known = new WeakSet();
  const masked = (el) => {
    const security = styleOf(el).webkitTextSecurity;
    return !!security && security !== "none";
  };
  /** The page says so without a word: its type, its mask, its autocomplete. */
  const technical = (el) => {
    if (el.type === "password") known.add(el);
    return (
      known.has(el) || masked(el) || /current-password|new-password|one-time-code/.test(autocomplete(el))
    );
  };

  const secret = (el) => {
    if (!el?.isConnected || !(/^(input|textarea|select)$/.test(el.localName) || el.isContentEditable))
      return false;
    if (technical(el)) return true;
    if (el.localName === "input" && !TEXT_TYPES.has(el.type)) return false;
    const words = wordsOf(el)
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[_-]+/g, " ");
    const group = groupOf(el);
    // Of a component, the words of the page too: what is drawn in a shadow root is no text of what is around it.
    const whole = group === document || treeOf(el) !== document || treeOf(group) !== document;
    const near = [group === document ? null : group, whole ? bodyOf.call(document) : null];
    const around = near.map((x) => (x instanceof HTMLElement ? clip(innerText.call(x), 600) : "")).join(" ");
    if (oneCharacter(el) && /\bpin\b|memorable/i.test(around)) return true;
    if (oneCharacter(el) && PASSWORD.test(around)) return true;
    if (el.localName === "select") return false;
    if (PASSWORD.test(words.replace(NOT_PASSWORD, " "))) return true;
    if ([labelOf(el), el.getAttribute("name"), el.id].some((s) => JUST_PIN.test((s ?? "").trim())))
      return true;
    if (NOT_CODE.test(words)) return false;
    if (SECRET_CODE.test(words)) return true;
    // Any other code, where the page signs someone in or says that it sent one.
    if (isCode(el) && !OTHER_CODE.test(words)) {
      if (
        LOGIN_PATH.test(location.pathname) ||
        LOGIN_HOST.test(location.hostname) ||
        LOGIN.test(clip(document.title, 200)) ||
        SENT.test(around) ||
        VERIFY.test(around)
      )
        return true;
    }
    return (
      el.maxLength === 1 &&
      splitCode(
        partsAround(el).filter((x) => x.localName === "input"),
        el,
      ).length > 0
    );
  };

  // ---- what the bot described

  /** Data of another kind than a sign-in, by the page's own account: a card, an address, a birth date. */
  const NOT_SIGN_IN =
    /\b(cc-[a-z-]+|bday[a-z-]*|street-address|address-[a-z0-9-]+|postal-code|transaction-[a-z]+|given-name|family-name)\b/;
  /** A payment, by the same account: nothing is pressed for a sign-in where one is being made. */
  const PAYMENT = /\b(cc-[a-z-]+|transaction-[a-z]+)\b/;
  /** Everything a person writes or picks in, whatever the page calls it. */
  const questions = (el) => {
    const parts = partsAround(el);
    // Without a form around it, what a page has besides the sign-in is no part of it: a search, a list of countries.
    if (groupOf(el) === document) return parts.filter((x) => isTextInput(x) && visible(x, REAL_PX));
    return parts.filter(
      (x) =>
        (/^(textarea|select)$/.test(x.localName) ||
          (x.localName === "input" &&
            !/^(hidden|checkbox|radio|submit|button|image|reset|file)$/.test(x.type))) &&
        visible(x, REAL_PX),
    );
  };
  const pays = (el) => questions(el).some((x) => PAYMENT.test(autocomplete(x)));
  /** Smaller than this, a password field is a page's trap for programs, not a question. */
  const REAL_PX = 8;
  /** What goes with `el`: all that goes with its form, else what lies in its dialog or page. */
  const partsAround = (el) => {
    const form = formOf(el);
    return form ? partsOf(form) : all(groupOf(el));
  };
  const groupInputs = (el) => partsAround(el).filter(isTextInput);
  /** The form of `el` asks for something else than a sign-in, or for a new password twice. */
  const asksOther = (el) => {
    const shown = groupInputs(el).filter((x) => visible(x, REAL_PX));
    return (
      [el, ...questions(el)].some((x) => NOT_SIGN_IN.test(autocomplete(x))) ||
      shown.filter((x) => x.type === "password" && x.maxLength !== 1).length > 1
    );
  };
  const doc = Math.random().toString(36).slice(2) + Date.now().toString(36);
  /** The last description, with its elements: this document only. */
  let plan = null;

  const elementOf = (node) => (node?.nodeType === 3 ? node.parentElement : node);
  /** The text field an element is, labels or wraps; null when that is not one field. */
  const fieldOf = (node) => {
    const el = elementOf(node);
    if (isTextInput(el)) return el;
    if (el?.localName === "label" && isTextInput(el.control)) return el.control;
    const inside = el?.querySelectorAll ? all(el).filter((x) => isTextInput(x) && visible(x)) : [];
    return inside.length === 1 ? inside[0] : null;
  };
  /** Drawn on the page. Its opacity does not count: many a code field is a clear box over six painted ones. */
  const present = (el) => {
    if (!el?.isConnected || el.ownerDocument !== document) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && styleOf(el).visibility === "visible";
  };
  const wordsNow = (el) =>
    clip(
      buttonText(el) ||
        Array.from(el.labels ?? [])
          .map(textOf)
          .join(" ") ||
        el.querySelector?.("img[alt]")?.alt ||
        el.querySelector?.("[aria-label]")?.getAttribute("aria-label") ||
        el.querySelector?.("svg title")?.textContent,
      90,
    );

  // ---- what may be pressed

  const BUTTONS = new Set(["button", "link"]);
  const WAYS = new Set([...BUTTONS, "radio", "menuitem", "menuitemradio", "option", "tab"]);
  const roleOf = (el) => {
    const said = (el.getAttribute("role") ?? "").trim().split(/\s+/)[0].toLowerCase();
    if (said) return said;
    if (el.localName === "button") return "button";
    if (el.localName === "a" && el.hasAttribute("href")) return "link";
    if (el.localName !== "input") return null;
    if (/^(submit|button|image)$/.test(el.type)) return "button";
    return el.type === "radio" ? "radio" : null;
  };
  /**
   * `frames`: every element of the page that shows another document, in closed shadow roots too (the agent finds them).
   */
  const isFrame = (el) => /^(iframe|frame|fencedframe|object|embed|portal)$/.test(el.localName);
  const holdsFrame = (el, frames) => [el, ...all(el)].some(isFrame) || frames.some((f) => contains(el, f));
  const isSubmitter = (el) =>
    (el.localName === "button" && el.type === "submit") ||
    (el.localName === "input" && /^(submit|image)$/.test(el.type));
  /**
   * A robot check drawn as a button or a box: it has an empty hidden answer of its own. A button only when it is alone with
   * that answer and is not what sends the form (there is another button for that): the hidden fields of a page belong to
   * no button of a list.
   */
  const isCheck = (el) => {
    if (!isBox(el) && (roleOf(el) !== "button" || isSubmitter(el))) return false;
    // What is drawn as a button without being one belongs to no form: it is looked at in the page.
    const drawnOnly = el.form === undefined;
    const group = drawnOnly ? (dialogOf(el) ?? document) : groupOf(el);
    const found = answerOf(el, group);
    if (!found || isBox(el)) return found?.empty === true;
    // Some write in it how far it is; what a check gives when it is answered is long.
    const waits = (x) => CAPTCHA.test(x.name) && x.value.length < 32;
    if (!found.empty && !found.answers.some(waits)) return false;
    const other = (x) => x !== el && !contains(el, x) && roleOf(x) === "button" && visible(x);
    return !all(found.at).some(other) && (drawnOnly ? all(group) : partsAround(el)).some(other);
  };
  /**
   * Everything a press on `el` may set off: what it holds (the mouse lands on that), what it lies in, and whatever one of
   * them is a label for.
   */
  const reaches = (el) => {
    const found = new Set([el, ...all(el)]);
    for (let n = up(el); n; n = up(n)) found.add(n);
    for (const x of [...found])
      if (x.localName === "label" && x.control) for (const y of [x.control, ...all(x.control)]) found.add(y);
    return [...found];
  };
  /** The buttons among them that send a form. Of a component in a form nothing here can tell: it is taken for one. */
  const sendersOf = (el) => reaches(el).filter((x) => (isSubmitter(x) || isComponent(x)) && formOf(x));
  /** A choice or a box to tick is only that: pressing it presses no button that sends a form. */
  const onlyPicks = (el) => {
    if (!isBox(el) && !/^(radio|menuitemradio)$/.test(roleOf(el))) return true;
    return reaches(el).every(
      (x) =>
        !isSubmitter(x) &&
        !(x.localName === "label" && x.control && isComponent(x.control) && !contains(x.control, el)),
    );
  };
  const mayPress = (el, frames) =>
    !holdsFrame(el, frames) &&
    !CAPTCHA.test(`${wordsNow(el)} ${labelOf(el)}`) &&
    !indirect(el) &&
    onlyPicks(el) &&
    !reaches(el).some(isCheck);
  /** The button, link or choice that `node` is, labels or is a part of; null when it is none that may be pressed. */
  const pressable = (node, roles, frames) => {
    let el = elementOf(node);
    if (isTextInput(el)) return null;
    if (el?.localName === "label" && el.control) el = el.control;
    while (el && !roles.has(roleOf(el))) el = up(el);
    return el && mayPress(el, frames) ? el : null;
  };
  /** `el` lies in something that floats over the page (`fixed`) and does not hold `mark`: a badge, a chat. */
  const floatsApart = (el, mark) => {
    for (let n = el; n && !contains(n, mark); n = up(n)) if (styleOf(n).position === "fixed") return true;
    return false;
  };
  /**
   * The hidden answer that belongs to `mark` (a frame, a box to tick, a button) in `group`, where it lies (`at`) and
   * whether it is `empty`; null when there is none. It is looked for around the mark, up to the form itself.
   */
  const answerOf = (mark, group) => {
    // A box with a name of its own is an answer itself ("remember=on"): what lies beside the form's button is the form's.
    const name = isBox(mark) ? mark.getAttribute("name") : null;
    for (let n = mark; n && n !== group && n !== document.body; n = up(n)) {
      const inside = all(n);
      // This is the form itself, not the check in it.
      if (inside.some((x) => isTextInput(x) && visible(x))) return null;
      if (name && inside.some((x) => roleOf(x) === "button")) return null;
      const answers = inside.filter(
        (x) =>
          ((x.localName === "textarea" && !visible(x)) || (x.localName === "input" && x.type === "hidden")) &&
          !(name && x.name === name) &&
          !floatsApart(x, mark),
      );
      if (answers.length > 0) return { at: n, answers, empty: answers.every((x) => !x.value) };
    }
    return null;
  };
  const emptyAnswer = (mark, group) => answerOf(mark, group)?.empty ?? null;
  const isBox = (el) =>
    // By what it is first: a page can call its frame a box.
    !isFrame(el) &&
    ((el.localName === "input" && el.type === "checkbox") || el.getAttribute("role") === "checkbox");
  const ticked = (el) => el.checked === true || el.getAttribute("aria-checked") === "true";
  /** A mark that floats over the page (`fixed`) asks nothing. */
  const floats = (el, group) => {
    for (let n = el; n && n !== group && n !== document.body; n = up(n))
      if (styleOf(n).position === "fixed") return true;
    return false;
  };
  /** The least of the page that holds `form` and all of its controls. */
  const roomOf = (form) => {
    const controls = controlsOf(form);
    let n = form;
    while (n && !controls.every((x) => contains(n, x))) n = up(n);
    return n ?? document;
  };
  /**
   * A robot check in the form of `el` that nobody answered: a frame drawn there, or a box nobody ticked, next to a hidden
   * answer that is empty, or letters to copy that nobody wrote. By its structure, not by whose it is. A frame without an
   * answer field is taken for unanswered when it calls itself a check.
   */
  const unanswered = (el, frames) => {
    const form = formOf(el);
    const group = groupOf(el);
    if (questions(el).some((x) => !x.value && CAPTCHA.test(wordsOf(x)))) return true;
    const boxes = partsAround(el).filter(
      (x) => isBox(x) && !ticked(x) && [x, ...(x.labels ?? [])].some((part) => visible(part)),
    );
    if (boxes.some((x) => emptyAnswer(x, group) === true)) return true;
    return frames.some((f) => {
      if (!present(f) || f.getBoundingClientRect().height < REAL_PX || floats(f, group)) return false;
      const answer = answerOf(f, group);
      const named = () => CAPTCHA.test(`${f.src ?? ""} ${f.title ?? ""}`);
      if (contains(group, f)) return answer ? answer.empty : named();
      // The form does not hold it, as in a table: it is of this form by its answer, or by where it lies.
      if (!form) return false;
      if (answer) return answer.empty && answer.answers.some((x) => formsOf(x).includes(form));
      return named() && !formOf(f) && contains(roomOf(form), f);
    });
  };

  /**
   * What a field is, at its strictest. The bot says which one it is; the page can only make it more secret: a one-time
   * code is one whatever the bot says, a field that is masked or that the bot itself could not type in (`secret`) is
   * hidden and never kept, and only a real password field gives a password that may be kept.
   */
  const strict = (el, said, boxes) => {
    if (said === "code" || boxes || /one-time-code/.test(autocomplete(el)))
      return { kind: "code", secret: true };
    const pin = el.inputMode === "numeric" || (el.maxLength > 0 && el.maxLength <= 8);
    if (said === "password" && technical(el) && !pin) return { kind: "password", secret: true };
    if (said === "password" || secret(el)) return { kind: "text", secret: true };
    return { kind: said, secret: false };
  };

  /**
   * `spec`: `{ id, fields: [{ id, kind }], options: [{ id }], submit, remember }`; `nodes` the elements it means, in
   * that order (`submit`, `remember` last, when true), and after them the page's `frames`. Answers `{ ok: false, code }` or
   * the page's facts, in its words.
   */
  function describe(spec, ...nodes) {
    if (window.top !== window) return { ok: false, code: "gone" };
    const asked = spec.fields.length + spec.options.length + (spec.submit ? 1 : 0) + (spec.remember ? 1 : 0);
    const frames = nodes.splice(asked);
    const fields = [];
    const taken = new Set();
    for (const f of spec.fields) {
      const node = nodes.shift();
      if (!elementOf(node)?.isConnected) return { ok: false, code: "gone" };
      const el = fieldOf(node);
      if (!el || !present(el) || indirect(el)) return { ok: false, code: "not_field" };
      const boxes = splitCode(groupInputs(el), el);
      const els = boxes.length ? boxes : [el];
      if (els.some((x) => taken.has(x))) return { ok: false, code: "not_field" };
      for (const x of els) taken.add(x);
      if (asksOther(el)) return { ok: false, code: "not_signin" };
      fields.push({ id: f.id, els, ...strict(el, f.kind, boxes.length > 0), label: labelOf(el) });
    }
    const options = [];
    for (const o of spec.options) {
      const node = nodes.shift();
      if (!elementOf(node)?.isConnected) return { ok: false, code: "gone" };
      const el = pressable(node, WAYS, frames);
      if (!el) return { ok: false, code: "not_field" };
      if (!present(el) && !Array.from(el.labels ?? []).some(present)) return { ok: false, code: "gone" };
      if (pays(el)) return { ok: false, code: "not_signin" };
      options.push({ id: o.id, el, label: wordsNow(el) });
    }
    const button = spec.submit ? nodes.shift() : null;
    const remember = spec.remember ? elementOf(nodes.shift()) : null;
    if ((spec.submit && !elementOf(button)?.isConnected) || (spec.remember && !remember?.isConnected))
      return { ok: false, code: "gone" };
    const form = fields.length > 0 ? formOf(fields[0].els[0]) : null;
    // The bot named no button: it is the one an Enter in the form presses, and the person reads which one that is.
    const first = submittersOf(form)[0] ?? null;
    const submit = spec.submit ? pressable(button, BUTTONS, frames) : first;
    if ((spec.submit && !submit) || (submit && !mayPress(submit, frames)))
      return { ok: false, code: "not_field" };
    if (spec.submit && !present(submit)) return { ok: false, code: "gone" };
    if (submit && pays(submit)) return { ok: false, code: "not_signin" };
    const box = remember?.control ?? remember;
    // One way to send it, and it is the one the bot means: with two, only a person tells them apart.
    const sends = submittersOf(form);
    const only = spec.submit ? sends.filter((el) => visible(el)) : sends;
    // A component may send the form too, and nothing here can tell.
    const ours = [...fields.flatMap((f) => f.els), submit, box].filter(Boolean);
    const theirs = (form ? controlsOf(form) : []).filter((x) => isComponent(x) && visible(x));
    for (const x of partsOf(form))
      if (isComponent(x)) theirs.push(...[x, ...all(x)].filter((y) => roleOf(y) === "button" && visible(y)));
    // Something else it asks, and still empty: the person has to see it.
    const asksMore = (form ? questions(fields[0].els[0]) : []).some(
      (x) => !x.value && !x.readOnly && !x.disabled && !ours.includes(x),
    );
    const unsure = (x) => !ours.some((el) => contains(x, el) || contains(el, x));
    const oneForm =
      !!form &&
      !theirs.some(unsure) &&
      !asksMore &&
      fields.every((f) => f.els.every((el) => el.form === form)) &&
      only.length === 1 &&
      (!submit || submit === only[0]) &&
      (!box || formsOf(box).includes(form));
    if (
      remember &&
      // A box with an empty hidden answer of its own is a robot check, whatever it is called.
      (!isBox(box) || !mayPress(box, frames))
    )
      return { ok: false, code: "not_field" };
    for (const f of fields) if (f.secret) for (const el of f.els) known.add(el);
    plan = { id: spec.id, fields, options, submit, words: submit ? wordsNow(submit) : null, remember: box };
    return {
      ok: true,
      doc,
      origin: location.origin,
      secure: location.protocol === "https:",
      fields: fields.map(({ id, kind, secret, label }) => ({ id, kind, secret, label })),
      options: options.map(({ id, label }) => ({ id, label })),
      submit: plan.words,
      remember: box ? labelOf(box) || wordsNow(remember) : null,
      oneForm,
      /** Enough to know these fields again in another document: what the page calls them, never what they hold. */
      door: fields.map((f) => marksOf(f.els[0])),
    };
  }
  /**
   * The buttons that send `form`, its own ones first, in the order they are written: an Enter presses the first one,
   * wherever a slot shows it.
   */
  const submittersOf = (form) => {
    const found = form ? [...new Set([...controlsOf(form), ...partsOf(form)])].filter(isSubmitter) : [];
    return [...found.filter((el) => el.form === form), ...found.filter((el) => el.form !== form)];
  };
  const marksOf = (el) =>
    [el.getAttribute("type") ?? "", el.getAttribute("name") ?? "", autocomplete(el), labelOf(el)].join("|");

  /** What the page still asks: its real password and code fields, and those of `door` (or of the last plan) again. */
  const asksFor = (door) =>
    all()
      .filter((el) => isTextInput(el) && visible(el, REAL_PX))
      .filter(
        (el) => technical(el) || plan?.fields.some((f) => f.els.includes(el)) || door.includes(marksOf(el)),
      )
      .map(marksOf)
      .join("\n");
  const asks = (door) => asksFor(door) !== "";
  /**
   * Whether a person can sign in here at all, by the page's own technical account of its fields. `surely`: not by an
   * e-mail field alone, which a letter being written has too.
   */
  const signsIn = (surely) =>
    all().some(
      (el) =>
        isTextInput(el) &&
        visible(el, REAL_PX) &&
        (technical(el) ||
          /\b(username|webauthn)\b/.test(autocomplete(el)) ||
          (!surely && (el.type === "email" || /\bemail\b/.test(autocomplete(el))))),
    );
  /**
   * A mark of what the page looks like, to tell when it changed: never read for a meaning, never leaves the browser as
   * text. `anywhere`: the same for two addresses that show the same.
   */
  const shape = (anywhere = false) => {
    const nodes = all();
    const seen = nodes.filter((el) => /^(input|button|a|iframe|select)$/.test(el.localName) && visible(el));
    const where = anywhere ? "" : `${doc} ${location.pathname}`;
    const text = `${where} ${clip(document.body?.innerText, 6000).replace(/\d+/g, "")} ${seen.map((el) => el.localName + (el.disabled ? "-" : "+")).join("")}`;
    let h = 0xcbf29ce484222325n;
    for (const c of text) h = BigInt.asUintN(64, (h ^ BigInt(c.codePointAt(0))) * 0x100000001b3n);
    return h.toString(36);
  };

  /** Every field of this document that got an answer of the card. */
  const written = new Set();
  const setNative = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const write = (el, value) => {
    el.focus({ preventScroll: true });
    setNative.call(el, value);
    written.add(el);
    // The page may have moved its parts since.
    shown = new WeakMap();
    el.dispatchEvent(
      new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }),
    );
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    globalThis.__ocw?.mark(el);
  };
  const formAction = getter(HTMLFormElement, "action");
  /**
   * Every address this form can post to is https and of the same site as the page (`site`, from the platform: this
   * document cannot tell which domains belong together); a script address stays in the page.
   */
  const ofSite = (url, site) => {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      (u.origin === location.origin || (!!site && !u.port && `.${u.hostname}`.endsWith(`.${site}`)))
    );
  };
  const postsSafely = (form, buttons, site) => {
    const addresses = form ? [formAction.call(form)] : [];
    for (const el of [...buttons, ...partsOf(form)])
      if (!isForm(el) && el.hasAttribute("formaction")) {
        // A component gives it to a button of its own.
        const said = el.getAttribute("formaction");
        addresses.push(
          el.formAction ?? (URL.canParse(said, document.baseURI) ? new URL(said, document.baseURI).href : ""),
        );
      }
    return addresses.every((a) => /^javascript:/i.test(a) || (URL.canParse(a) && ofSite(a, site)));
  };
  /**
   * What goes with the answers in `fields` stays on the site when `button` is pressed: every form that takes one of them,
   * and the button itself when it sends one of those. `filled`: the button is the one of the fields. A form without an
   * answer ("Continue with …") goes where the site sends it; with a copy of a secret one, the browser stops it on its way
   * (`takesAway`).
   */
  const staysHome = (fields, button, filled, site) => {
    if (all().some(indirect)) return false;
    const buttons = button ? [...new Set([button, ...sendersOf(button)])] : [];
    const theirs = buttons.flatMap(formsOf);
    const forms = new Set([...fields.flatMap(formsOf), ...(filled ? theirs : [])]);
    const sends = filled || theirs.some((f) => forms.has(f)) ? buttons : [];
    return [null, ...forms].every((form) => postsSafely(form, sends, site));
  };
  const here = (origin) =>
    window.top === window &&
    location.protocol === "https:" &&
    location.origin === origin &&
    origin !== "null";

  /**
   * Writes the person's values. Refused (nothing written) unless this top-level document's origin is `origin`, over
   * https, the plan is the one the person answered, its elements are still there and still what they were, the button
   * included, and their form posts to its own site only.
   */
  function fill(planId, origin, values, remember, site, ...frames) {
    if (!here(origin)) return { ok: false, code: "origin" };
    if (!plan || plan.id !== planId) return { ok: false, code: "changed" };
    const given = plan.fields.filter((f) => values[f.id] !== undefined);
    if (given.length === 0 || given.length !== Object.keys(values).length)
      return { ok: false, code: "changed" };
    if (
      given.some((f) => f.els.some((el) => !present(el) || !isTextInput(el)) || labelOf(f.els[0]) !== f.label)
    )
      return { ok: false, code: "changed" };
    if (given.some((f) => f.els.some(asksOther))) return { ok: false, code: "changed" };
    if (plan.submit && !sameButton(plan.submit, plan.words, frames)) return { ok: false, code: "changed" };
    const els = given.flatMap((f) => f.els);
    if (!staysHome(els, plan.submit, true, site)) return { ok: false, code: "insecure_form" };
    for (const f of given) {
      const value = f.kind === "code" ? values[f.id].replace(/\s+/g, "") : values[f.id];
      if (f.els.length === 1) write(f.els[0], value);
      else for (const [at, el] of f.els.entries()) write(el, [...value][at] ?? "");
    }
    const box = plan.remember;
    if (remember && box?.isConnected && !ticked(box) && mayPress(box, frames)) box.click();
    press.el = plan.submit;
    press.words = plan.words;
    press.last = given.at(-1).els.at(-1);
    press.fields = els;
    press.site = site;
    return { ok: true };
  }

  /** The same words; a countdown in them ("Resend (29)") is no difference, a number on its own is. */
  const sameWords = (a, b) =>
    a === b || (/\p{L}{2}/u.test(a) && a.replace(/\d+/g, "") === b.replace(/\d+/g, ""));
  /** Still the button, link or choice that was described, by what it is and by what it says, and where nothing is paid. */
  const sameButton = (el, words, frames) =>
    el.isConnected &&
    WAYS.has(roleOf(el)) &&
    mayPress(el, frames) &&
    sameWords(wordsNow(el), words) &&
    !pays(el);
  /**
   * Points at one of the options of the plan: the same element, saying the same. It may send a form that an earlier card
   * filled, which goes to its own site only, as when the answer went in.
   */
  function choose(planId, origin, id, site, ...frames) {
    if (!here(origin)) return { ok: false, code: "origin" };
    const found = plan?.id === planId ? plan.options.find((o) => o.id === id) : null;
    if (!found || !sameButton(found.el, found.label, frames)) return { ok: false, code: "changed" };
    const radio = roleOf(found.el) === "radio";
    const [el, words] = radio ? [plan.submit, plan.words] : [found.el, found.label];
    // The page's own script may send any form of it: every one that holds an answer.
    const fields = [...written].filter((x) => x.isConnected && x.value && formOf(x));
    Object.assign(press, { el, words, last: null, fields, site });
    if (!sameForm(el)) return { ok: false, code: "insecure_form" };
    if (radio) found.el.click();
    return { ok: true };
  }

  /**
   * What the agent clicks next (`el`, which says `words`), or the field an Enter goes to when there is nothing to click
   * (`last`); the fields with an answer of the card that go with it, and the site their form may post to.
   */
  const press = { el: null, words: null, last: null, fields: [], site: null };
  /** The form still is what the person answered: nothing else is asked in it and it goes nowhere else. */
  const sameForm = (button) => {
    const fields = press.fields.filter((el) => el.isConnected);
    return !fields.some(asksOther) && staysHome(fields, button, press.last !== null, press.site);
  };
  /** What a real click at the point would reach is this frame, however many shadow roots it lies in. */
  const frameAt = (frames, x, y) =>
    frames.some((f) => f.isConnected && treeOf(f).elementFromPoint?.(x, y) === f);
  /**
   * Where to click: the button's centre, `hit` when nothing covers it; null when there is none. `held`: not to be pressed
   * by a program (it is not the button of the card any more, or a frame lies over it). `wait`: not yet, the button sleeps
   * (`off`) or a robot check waits (`check`).
   */
  function target(...frames) {
    const { el } = press;
    if (!el?.isConnected) return null;
    // Asleep it can't be pressed, whatever it says: many say "One moment" while what was typed is on its way.
    const senders = sendersOf(el);
    if ([el, ...senders].some((x) => x.matches(":disabled")) || el.getAttribute("aria-disabled") === "true")
      return { wait: "off" };
    // Drawn as asleep, whatever it says meanwhile: a click goes through it. A hidden one goes by Enter.
    const asleep = (x) => styleOf(x).pointerEvents === "none";
    if (asleep(el) && !(press.last && !present(el)) && all(el).every(asleep)) return { wait: "off" };
    if (!sameButton(el, press.words, frames) || senders.some(pays) || !sameForm(el)) return { held: true };
    // A way out of the form, such as "Continue with …", does not send it.
    if ([...(press.last ? [el] : []), ...senders].some((x) => unanswered(x, frames)))
      return { wait: "check" };
    // The button an Enter presses may have no place on the page.
    if (press.last && !present(el)) return null;
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (frameAt(frames, x, y)) return { held: true };
    let top = document.elementFromPoint(x, y);
    for (let next = top; next; ) {
      const inner = shadowOf(top)?.elementFromPoint(x, y);
      next = inner && inner !== top ? inner : null;
      top = next ?? top;
    }
    if (asleep(el) && !(top && contains(el, top))) return { wait: "off" };
    if (top && frames.some((f) => present(f) && contains(top, f) && !contains(top, el)))
      return { held: true };
    return { x, y, hit: !!top && contains(el, top) };
  }
  /** What was answered is no longer on the page, or the page emptied its fields: it took it. */
  const left = () =>
    press.last ? !present(press.last) || press.fields.every((el) => !el.value) : !press.el?.isConnected;
  /** A click by the document itself, for a button something else covers. */
  const click = (...frames) => {
    const at = target(...frames);
    if (at && !at.held && !at.wait) press.el.click();
    return at;
  };
  /**
   * Focuses the last filled field for an Enter key; false when the page moved the focus elsewhere. `held`: the Enter would
   * press another button than the card's, or send what `target` would not. `unheard`: the browser sends nothing for it, two
   * fields without a button or none in a form; only the page's own script may.
   */
  const focusLast = (...frames) => {
    const el = press.last;
    if (!el?.isConnected) return false;
    const [first] = submittersOf(formOf(el));
    const other = first ? press.words === null || !sameButton(first, press.words, frames) : false;
    if (other || pays(el) || !sameForm(first ?? null) || unanswered(el, frames)) return "held";
    el.focus();
    if (treeOf(el).activeElement !== el) return false;
    const form = formOf(el);
    const written = (x) =>
      x.localName === "input" &&
      !/^(hidden|checkbox|radio|submit|button|image|reset|file|range|color)$/.test(x.type);
    return first || (form && controlsOf(form).filter(written).length < 2) ? true : "unheard";
  };

  /** A click that picks from such a list: an option of it, or the open list itself. */
  const secretPick = (el) => {
    const list = (el?.nodeType === 3 ? el.parentElement : el)?.closest?.("select");
    return !!list && (el !== list || list.multiple || list.size > 1) && secret(list);
  };

  const drawn = (min) => (document.body?.innerText ?? "").trim().length >= min;

  /** `fn` with the closed shadow roots among what the agent handed over learnt, and the rest as they came. */
  const seeing =
    (fn) =>
    (...args) => {
      shown = new WeakMap();
      for (const x of args) if (x instanceof ShadowRoot) closed.set(x.host, x);
      return fn(...args.filter((x) => !(x instanceof ShadowRoot)));
    };

  globalThis.__ocwSignIn = {
    secret,
    drawn,
    secretPick,
    describe: seeing(describe),
    fill: seeing(fill),
    choose: seeing(choose),
    asks: seeing(asks),
    asksFor: seeing(asksFor),
    signsIn: seeing(signsIn),
    shape: seeing(shape),
    target: seeing(target),
    left,
    click: seeing(click),
    focusLast: seeing(focusLast),
    doc: () => doc,
  };
}
/* c8 ignore stop */

const POLL_MS = 350;
/** After an answer: the page is looked at again once it changed and stood still, or this long after it did not. */
const SETTLE_MS = 12_000;
const SAME_MS = 4_000;
const STILL_POLLS = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Text values worth hiding if the page repeats them; shorter ones would blank unrelated text. */
export const SECRET_MIN = 4;

/**
 * Replaces every occurrence of the typed secrets in `text`, longest first, however the page spaces them. A secret made
 * of digits hides every number that long: hiding only the right one would tell whoever can put numbers on the page
 * (a bot that types guesses) which one it is.
 */
export function scrubTyped(text, secrets) {
  let out = String(text ?? "");
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    const words = s.split(/\s+/).filter(Boolean);
    const compact = words.join("");
    if (compact.length < SECRET_MIN) continue;
    if (/^\d+$/.test(compact)) {
      out = out.replace(new RegExp(`\\d(?:\\s?\\d){${compact.length - 1},}`, "gu"), "[redacted]");
      continue;
    }
    const literal = words.map((w) => w.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("\\s+");
    out = out.replace(new RegExp(literal, "gu"), "[redacted]");
  }
  return out;
}

/**
 * The typed secrets a bot's own words may hold: it knows them already, and hiding them would tell it that its guess was
 * right. Digits are left to `scrubTyped`, which never tells one number from another.
 */
export function knownFrom(text, secrets) {
  const forms = [String(text ?? "")];
  try {
    forms.push(decodeURIComponent(forms[0].replace(/\+/g, " ")));
  } catch {
    // Not an encoded address.
  }
  const flat = forms.map((f) => f.replace(/\s+/g, ""));
  return [...secrets].filter((s) => {
    const compact = s.replace(/\s+/g, "");
    return !/^\d+$/.test(compact) && flat.some((f) => f.includes(compact));
  });
}
/** Shorter than this, a word or a number is in many an address by chance: only a whole value counts. */
const CHANCE = { digits: 6, text: 8 };
const windows1252 = new TextDecoder("windows-1252");
/** The bytes of a text as one character each, and with every `%41` of it read; a broken one stays as it is. */
const bytesOf = (x) => (Buffer.isBuffer(x) ? x : Buffer.from(String(x ?? ""))).toString("latin1");
const unescaped = (x) =>
  x
    .replace(/\+/g, " ")
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
/** What such bytes say in the encodings a page may choose, without spaces or case: a host name has none. */
const flat = (x) => x.replace(/\s+/g, "").toLowerCase();
const readingsOf = (bytes) => {
  const said = [bytes, unescaped(bytes), unescaped(unescaped(bytes))].flatMap((x) => {
    const raw = Buffer.from(x, "latin1");
    return [raw.toString("utf8"), windows1252.decode(raw)];
  });
  const entities = (x) =>
    x.replace(/&#(\d{1,7});/g, (all, n) => (Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : all));
  // As a text in data writes them: `\"`, `\u00e9`.
  const quoted = (x) =>
    x
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\(["\\/])/g, "$1");
  const plain = said.map(entities);
  return [...new Set([...plain, ...plain.filter((x) => x.includes("\\")).map(quoted)].map(flat))];
};
const isUtf8 = (bytes) =>
  Buffer.from(Buffer.from(bytes, "latin1").toString("utf8")).toString("latin1") === bytes;

/**
 * Whether a page is being sent off (`addresses`: where to, and what else goes along as one; `body`) with one of `secrets`
 * in it, however the page put it there: in an address, in a field or its name, spaced, in another encoding, or cut into
 * the fields that follow each other.
 */
export function takesAway(addresses, body, secrets) {
  const wanted = [...secrets].map(flat).filter((s) => s.length >= SECRET_MIN);
  if (wanted.length === 0) return false;
  const sent = [...addresses.filter(Boolean), body].map(bytesOf);
  const readings = sent.flatMap(readingsOf);
  const values = sent.map((x) => {
    const pairs = x.split("&").map((pair) => pair.slice(pair.indexOf("=") + 1));
    const lines = [...x.matchAll(/^[^\r\n=]*=([^\r\n]*)\r$/gm)].map((m) => m[1]);
    const parts = [...x.matchAll(/\r\n\r\n([^\r\n]*)\r\n--/g)].map((m) => m[1]);
    return [pairs, lines, parts].map((all) =>
      all.filter((v) => v.length < 64).map((v) => flat(unescaped(v))),
    );
  });
  // One after the other, and those of one character whatever longer ones lie between them.
  const joined = values.flat().flatMap((all) => [all.join(""), all.filter((v) => v.length === 1).join("")]);
  const short = (s) => s.length < (/^\d+$/.test(s) ? CHANCE.digits : CHANCE.text);
  // Cut at the lines before their ends are lost. Whole: between two marks of an address or a list, whatever it holds.
  const lines = wanted.some(short) ? sent.flatMap((x) => x.split(/\r?\n/)).flatMap(readingsOf) : [];
  const edge = (c) => c === undefined || `&=?#/;:,"'|@()[]{}<>`.includes(c);
  const whole = (s) =>
    lines.some((x) => {
      for (let i = x.indexOf(s); i >= 0; i = x.indexOf(s, i + 1))
        if (edge(x[i - 1]) && edge(x[i + s.length])) return true;
      return false;
    });
  const singles = joined.filter((_, i) => i % 2 === 1);
  // Letters that this can't read may be any. Of the body only: an honest address on the way back may hold a broken one.
  const unread = !isUtf8(unescaped(sent.at(-1)));
  return wanted.some(
    (s) =>
      (unread && /[^\x20-\x7e]/.test(s)) ||
      (short(s)
        ? whole(s) || singles.some((x) => x.includes(s))
        : [...readings, ...joined].some((x) => x.includes(s))),
  );
}

/** Whether the bot's own `text` holds `secret`, escaped any number of times: whoever opens an address undoes some of it. */
export function saidIn(text, secret) {
  const s = flat(secret);
  let x = bytesOf(text);
  for (let i = 0; i < 64; i += 1) {
    if (readingsOf(x).some((r) => r.includes(s)) || takesAway([Buffer.from(x, "latin1")], null, [secret]))
      return true;
    const next = unescaped(x);
    if (next === x) return false;
    x = next;
  }
  return false;
}

/**
 * Addresses a page was sent to with a secret after their `#`, which their request does not say. A page can ask for any
 * number of them, of any length: past a few, every address counts as one.
 */
export function carriers() {
  const known = new Set();
  let any = false;
  return {
    add(address) {
      if (known.size < 200 && address.length <= 2_048) known.add(address);
      else any = true;
    },
    has: (address) => any || known.has(address),
    size: () => known.size,
  };
}

/** How deep one answer about the tree goes: the protocol cuts a deeper one short. */
const TREE_DEPTH = 40;

/**
 * The elements of a node tree (CDP, pierced) that show another document, wherever they are, and the closed shadow roots,
 * which the page's own world can't enter; `deeper`: where the answer stopped.
 */
function framesIn(root) {
  const found = [];
  const deeper = [];
  const next = [root];
  while (next.length > 0) {
    const n = next.pop();
    if (n.shadowRootType === "closed") found.push(n.backendNodeId);
    if (
      n.nodeType === 1 &&
      // The page itself has the id of its own frame.
      n.localName !== "html" &&
      (n.frameId || n.contentDocument || /^(iframe|frame|object|embed)$/i.test(n.localName))
    )
      found.push(n.backendNodeId);
    if (!n.children && n.childNodeCount > 0) deeper.push(n.backendNodeId);
    // What is inside another document is no element of this one.
    next.push(...(n.children ?? []), ...(n.shadowRoots ?? []));
  }
  return { found, deeper };
}

const MOVED = Symbol("moved");

/**
 * The card's hands on one page. `world()` resolves the isolated world's execution context of the current top-level
 * document; `click(x, y, still)` and `enter()` are real input events (`still` runs once the pointer is there and throws to
 * stop the press); `loading()` says whether a navigation is on its way.
 */
export function createSignInDriver({ cdp, world, click, enter, loading }) {
  /** `objects`: elements handed over after `args`, resolved in the same world as `resolve` does it. */
  async function call(fn, args = [], objects = null) {
    const contextId = await world();
    await cdp.send("Runtime.evaluate", { contextId, expression: `(${installSignInWorld})()` });
    const objectGroup = `ocw-${Math.random().toString(36).slice(2)}`;
    const resolve = async (backendNodeId) =>
      (await cdp.send("DOM.resolveNode", { backendNodeId, executionContextId: contextId, objectGroup }))
        .object.objectId;
    try {
      const objectIds = objects ? await objects(resolve, contextId, objectGroup) : [];
      const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
        executionContextId: contextId,
        functionDeclaration: `function (...args) { return __ocwSignIn.${fn}(...args); }`,
        arguments: [...args.map((value) => ({ value })), ...objectIds.map((objectId) => ({ objectId }))],
        returnByValue: true,
      });
      if (exceptionDetails) throw new Error("the sign-in form failed");
      return result?.value;
    } finally {
      if (objects) await cdp.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  }

  /** Every element that shows another document, and every closed shadow root. One that went meanwhile is none. */
  async function frames(resolve, contextId, objectGroup) {
    const { result } = await cdp.send("Runtime.evaluate", { contextId, expression: "document", objectGroup });
    const seen = new Set();
    let next = [{ objectId: result.objectId }];
    while (next.length > 0) {
      const trees = await Promise.all(
        next.map((of) => cdp.send("DOM.describeNode", { ...of, depth: TREE_DEPTH, pierce: true })),
      );
      const read = trees.map(({ node }) => framesIn(node));
      for (const id of read.flatMap((x) => x.found)) seen.add(id);
      next = read.flatMap((x) => x.deeper).map((backendNodeId) => ({ backendNodeId }));
    }
    const ids = await Promise.all([...seen].map((id) => resolve(id).catch(() => null)));
    return ids.filter((id) => id !== null);
  }

  /** A question that a navigation cut short, asked again of the next document. */
  async function steady(fn, args) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call(fn, args, frames);
      } catch (err) {
        if (attempt >= 8) throw err;
        await sleep(250);
      }
    }
  }

  /** The page's shape, or null while a navigation replaces the document. */
  const shape = () => call("shape", [false], frames).catch(() => null);

  /** Waits until the page answered: it looks different from `before` and stands still, or nothing happened for a while. */
  async function settled(before) {
    const started = Date.now();
    let prev = null;
    let still = 0;
    while (Date.now() - started < SETTLE_MS) {
      await sleep(POLL_MS);
      const now = loading() ? null : await shape();
      still = now !== null && now === prev ? still + 1 : 0;
      prev = now;
      if (still >= STILL_POLLS && (now !== before || Date.now() - started >= SAME_MS)) return;
    }
  }

  /** Whether the page goes on by itself: many send a code at its last digit, and say so on their button. */
  async function movesOn(doc, polls = 8) {
    for (let i = 0; i < polls; i += 1) {
      if (loading() || (await call("doc").catch(() => null)) !== doc) return true;
      if (await call("left").catch(() => true)) return true;
      await sleep(200);
    }
    return false;
  }

  /**
   * "held": what is there is not the card's button any more, a robot check waits, or the page can't be checked: nothing was
   * pressed. `before`: how the page looked without the answer.
   */
  async function press(filled, before) {
    const doc = await call("doc");
    const start = before ?? (await shape());
    const held = async () => ((await movesOn(doc)) ? null : "held");
    let waits = null;
    for (let i = 0; i < 12; i += 1) {
      if ((await call("doc").catch(() => null)) !== doc) return null;
      // No answer: the page moved on, or it can't be checked.
      const at = await call("target", [], frames).catch(() => ({ wait: "lost" }));
      waits = at?.wait ?? null;
      if (at === null) break;
      if (at.held) return held();
      if (!at.wait) {
        if (!at.hit) {
          const done = await call("click", [], frames).catch(() => ({ wait: "lost" }));
          if (done?.held) return held();
          if (done && !done.wait) return null;
          waits = done?.wait ?? null;
          await sleep(200);
          continue;
        }
        // Proved once more under the pointer: a page can answer to it.
        let now = at;
        const pressed = await click(at.x, at.y, async () => {
          now = await call("target", [], frames).catch(() => null);
          if (!now?.hit || Math.abs(now.x - at.x) > 2 || Math.abs(now.y - at.y) > 2) throw MOVED;
        }).then(
          () => true,
          (err) => {
            if (err !== MOVED) throw err;
            return false;
          },
        );
        if (pressed) return null;
        if (now?.held) return held();
      }
      // A framework enables the button once it saw the values, and some checks answer themselves.
      await sleep(200);
    }
    if (waits === "check" || waits === "lost") return held();
    // Asleep to the end: nothing was pressed, and an Enter would do nothing either. Unless the page sends it by itself,
    // which takes as long as its network, many put it to sleep until a robot check or another box is answered.
    if (waits === "off") return (await movesOn(doc, 25)) ? null : "held";
    const ready = await call("focusLast", [], frames).catch(() => "held");
    if (ready === "held") return held();
    if (ready) {
      await enter();
      if (ready !== "unheard") return null;
      // As long as a network takes: it moves on, or says something. It may have, before the Enter: many send a code by
      // themselves.
      for (let i = 0; i < 25; i += 1) {
        if (await movesOn(doc, 1)) return null;
        const now = await shape();
        if (now !== null && start !== null && now !== start) return null;
      }
      return "held";
    }
    // The page took the focus elsewhere: it goes on by itself with what was written. A choice that never stood still was
    // not pressed.
    return filled || (await movesOn(doc, 25)) ? null : "held";
  }

  async function answer(fn, args) {
    const before = await shape();
    const done = await call(fn, args, frames);
    if (!done?.ok) return { ok: false, code: done?.code ?? "changed" };
    await sleep(200);
    if ((await press(fn === "fill", before).catch(() => null)) === "held")
      return { ok: false, code: "not_sent" };
    await settled(before);
    return { ok: true };
  }

  return {
    /** `nodes`: the elements the bot pointed at, by their backend ids. */
    describe: (spec, nodes) =>
      call("describe", [spec], async (resolve, ...at) => [
        ...(await Promise.all(nodes.map(resolve))),
        ...(await frames(resolve, ...at)),
      ]),
    fill: ({ plan, origin, values, remember, site }) =>
      answer("fill", [plan, origin, values, remember === true, site ?? null]),
    choose: ({ plan, origin, optionId, site }) => answer("choose", [plan, origin, optionId, site ?? null]),
    asks: (door = []) => steady("asks", [door]),
    /** Whether the page has a field to sign in with, given a moment to get there by itself. */
    async signsIn(surely = false) {
      for (let i = 0; i < 10; i += 1) {
        if (await steady("signsIn", [surely])) return true;
        await sleep(300);
      }
      return false;
    },
    asksFor: (door = []) => steady("asksFor", [door]),
    shape: (anywhere = false) => steady("shape", [anywhere]),
    drawn: (min) => call("drawn", [min]),
  };
}
