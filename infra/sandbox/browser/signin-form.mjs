// The sign-in form reader and writer of the bot browser agent (ADR-0152). No dependencies.
//
// `installSignInWorld` runs in the agent's isolated world (world.mjs) of the page's TOP-LEVEL document only; page
// scripts cannot see or replace it. It answers three questions, never with a value a person typed:
//   read()    which step of a sign-in the page shows: `{ kind, fields, options, error, hint, number, captcha }`;
//   fill()    writes the person's values, only while this document's own origin is the https origin the person saw. The
//             check and the writes are one synchronous call inside the document, so no navigation fits between them;
//   choose()  finds one of the options `read` listed.
// The button is then clicked by the agent with a real mouse event at a hit-tested point.
//
// Text the page shows (labels, errors, hints) is untrusted and only ever goes to the person's card. Frames are never
// read or written: a sign-in inside an iframe is `unknown`, and a person finishes it in the live view. So is a CAPTCHA.

export const STEP_KINDS = [
  "credentials",
  "identifier",
  "password",
  "code",
  "choice",
  "approval",
  "captcha",
  "unknown",
  "none",
];

/* c8 ignore start: runs in the browser's isolated world, covered by signin-form.test.mjs in a real Chromium. */
export function installSignInWorld() {
  if (globalThis.__ocwSignIn) return;

  const LOGIN =
    /\b(log|sign)[\s-]?(in|on)\b|\blogin\b|\bsignin\b|\bsso\b|\bauth(enticat\w*|orize)?\b|iniciar? (de )?sesi[oó]n|inicia sesi[oó]n|\bacced(er|e|a)\b|\bacceso\b|\bentrar\b|identif[ií]c\w+|\bconnexion\b|se connecter|\banmeld\w+|\baccedi\b|\bentrar na\b/i;
  const LOGIN_PATH =
    /(^|[/._-])(login|log-in|signin|sign-in|sign_in|sso|auth|oauth2?|authorize|session\/new|acceso|acceder|identifier|challenge)([/._?-]|$)/i;
  const LOGIN_HOST = /^(login|signin|auth|accounts?|id|sso|identity|idp|secure)\./i;
  const NEXT =
    /^(next|continue|log ?in|sign ?in|log ?on|submit|verify|confirm|send|ok|enter|unlock|siguiente|continuar|entrar|acceder|iniciar sesi[oó]n|inicia sesi[oó]n|verificar|comprobar|confirmar|enviar|aceptar|avanzar|weiter|anmelden|suivant|connexion|se connecter|avanti|accedi|seguinte)\b/i;
  const NOT_SUBMIT =
    /forgot|forgotten|reset|create|sign ?up|register|show|hide|toggle|cancel|back\b|google|apple|facebook|microsoft|github|passkey|olvid|crear|registr|mostrar|ocultar|cancelar|volver|atr[aá]s/i;
  const SIGN_UP =
    /sign ?up|create (an |your )?account|register|join now|reg[ií]strate|crear (una |tu )?cuenta|newsletter|subscribe|suscr[ií]b/i;
  const CODE =
    /one.?time|\botp\b|\bmfa\b|\b2fa\b|\btotp\b|two.?factor|verification|verif(y|icar)|security code|auth(entication|enticator)? code|\bpasscode\b|\bcode\b|c[oó]digo|\btoken\b|bestätigungscode|\bcodice\b/i;
  const NOT_CODE =
    /zip|postal|country|area code|promo|coupon|discount|gift|referral|invit|descuento|cup[oó]n|pa[ií]s/i;
  const STRICT_CODE = /one.?time|\botp\b|\bmfa\b|\b2fa\b|\btotp\b|verification|verificaci[oó]n/i;
  const PASSWORD =
    /pass ?(word|phrase)|passwd|\bpwd\b|\bpass\b|contrase|\bclave\b|passwort|kennwort|mot de passe|\bsenha\b/i;
  const USER =
    /user|e-?mail|log[io]n|phone|mobile|\btel\b|account|identifier|member|usuario|correo|tel[eé]fono|m[oó]vil|cuenta|\bdni\b|\bnif\b|benutzer|utilisateur|utente/i;
  const SEARCH = /search|buscar|query|^q$|^s$/i;
  const CAPTCHA = /captcha|not a robot|no soy un robot/i;
  const CAPTCHA_SRC =
    /recaptcha\/(api2|enterprise)\/(anchor|bframe)|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs|funcaptcha|captcha/i;
  const METHOD =
    /text message|\bsms\b|\btext\b|\bcall\b|phone|e-?mail|authenticator|\bapp\b|passkey|security key|backup code|recovery code|verification code|whatsapp|mensaje|llamada|correo|aplicaci[oó]n|clave de (acceso|seguridad)|c[oó]digo|tel[eé]fono|password|contraseña/i;
  const OTHER_WAY =
    /another way|other way|different (method|way)|other (options|methods)|more options|use (a|your|an) .{0,30}instead|resend|send (it |the code |code )?again|new code|didn.t (get|receive)|otra (forma|manera|opci[oó]n)|otro m[eé]todo|reenviar|volver a enviar|no (me )?ha llegado/i;
  const VERIFY =
    /verif|confirm (it.s|that it.s|your identity)|prove it.s you|two.?(factor|step)|2-step|second factor|choose how|select a method|how (do|would) you (want|like)|dos pasos|doble factor|comprueba|confirma (que eres|tu identidad)|elige (c[oó]mo|un m[eé]todo)|c[oó]mo quieres/i;
  const CONFIRM =
    /stay signed in|keep (me|you) signed in|trust this (device|browser)|remember (this (device|browser)|me)|save (your )?(login|sign-?in)|is (this|that) you|was this you|did you just|are you trying to sign in|mantener la sesi[oó]n|permanecer conectad|confiar en este|recordar (este|en este)|guardar (tu )?(inicio de sesi[oó]n|informaci[oó]n)|(has sido|eres|fuiste) t[uú]/i;
  const YES_NO =
    /^(yes|no|not now|skip|continue|trust|don.t trust|save|don.t save|allow|deny|ok|got it|remember|maybe later|s[ií]|ahora no|omitir|continuar|confiar|no confiar|guardar|permitir|denegar|aceptar|recordar|m[aá]s tarde)\b/i;
  const APPROVE =
    /(check|open|unlock|look at) your (phone|mobile|device|tablet)|open the .{1,40} app|approve (the|this|your)? ?(sign|log|request|notification)|sent (a |you a )?(push|notification|prompt)|tap yes|confirm on your|waiting for (approval|your)|(abre|mira|comprueba|desbloquea|revisa) (tu|el) (tel[eé]fono|m[oó]vil|dispositivo)|abre la app|aprueba|(hemos enviado|te enviamos) una notificaci[oó]n|confirma en tu/i;
  const ERROR =
    /incorrect|wrong|invalid|doesn.t match|do(es)? not match|didn.t match|not recogni[sz]|couldn.t (find|verify|sign)|could not (find|verify|sign)|no account|try again|expired|too many|locked|failed|not valid|required|not correct|isn.t correct|no coincide|incorrec|incorret|err[oó]ne|erroné|no (es|son) (correct|v[aá]lid)|inv[aá]lid|no (hemos )?(encontrad|reconoc)|caducad|equivocad|demasiados|int[eé]ntalo|vuelve a intentar|bloquead|ung[uü]ltig|falsch|errat/i;
  /** A page without a form that is not a way in: a locked account, a refused approval, a link that ran out. */
  const DEAD_END =
    /locked|suspended|disabled|deactivated|denied|rejected|declined|cancell?ed|too many|try again|expired|couldn.t|could not|unable to|not (allowed|authori[sz]ed)|(something|went) wrong|bloquead|suspendid|desactivad|deneg|rechazad|cancelad|demasiad|int[eé]ntalo|caducad|no (hemos podido|se pudo|se ha podido|tienes acceso)|algo (ha ido|fue|sali[oó]) mal/i;
  /**
   * A refusal on a page of its own, with only a link back. The words must belong together ("the password you entered is
   * incorrect"): a small dashboard may well say that a build failed or that a login failed yesterday.
   */
  const REFUSED = (() => {
    const noun = String.raw`(?:user ?names?|user ?ids?|users?|e-?mails?(?: address)?|passwords?|passcode|credentials?|log-?in|sign-?in|account|usuarios?|correos?|contraseñas?|claves?|credenciales|cuenta|mot de passe|identifiants?|passwort|kennwort|benutzer(?:name)?|anmeldedaten|usu[aá]rio|senha)`;
    const wrong = String.raw`(?:incorrec\p{L}*|wrong|invalid|inv[aá]lid[oa]s?|err[oó]ne[oa]s?|equivocad[oa]s?|falsch\p{L}*|ung[uü]ltig\p{L}*)`;
    const words = String.raw`(?:[\p{L}\d'’/-]+ ){0,3}`;
    const login = String.raw`(?:log|sign)[ -]?(?:in|on)`;
    return new RegExp(
      [
        `(?<!\\p{L})(?:${wrong}(?! with)|bad) ${words}${noun}(?!\\p{L})`,
        `(?<!\\p{L})${noun} (?:${words}(?:is|are|was|were|es|son|est|sont|ist|sind) )?${wrong}`,
        `(?<!\\p{L})${noun} (?:${words}(?:is|are|was|were) )?not (?:valid|correct|found|recogni[sz]ed)(?! (?:until|before|for))`,
        `(?<!\\p{L})${noun} (?:do|does|did)(?: not|n.t) (?:match|exist)`,
        `(?<!\\p{L})${noun} (?:no (?:es |son )?(?:v[aá]lid|correct)|no (?:coincid|existe))`,
        `(?<!(?:last|latest|previous|recent) )(?<!\\p{L})(?:${login}|authentication)(?: attempt)?(?: has| was)? (?:failed|unsuccessful|not successful)`,
        "(?:inicio de sesi[oó]n|acceso|autenticaci[oó]n)(?: ha)? (?:fallid|fallad)|anmeldung fehlgeschlagen",
        "contact your (?:system )?admin|contact[ae] con (?:tu|el) administrador",
      ].join("|"),
      "iu",
    );
  })();
  /** The sentence of `text` that says so, unless the page also offers to sign out: it is inside then. */
  const refusalIn = (text, nodes) => {
    const m = REFUSED.exec(text);
    if (!m || clickables(nodes).some((el) => SIGN_OUT.test(buttonText(el)))) return null;
    const from = Math.max(
      0,
      ...[". ", "! ", "? "].map((p) => text.lastIndexOf(p, m.index) + 2).filter((i) => i > 1),
    );
    return clip(text.slice(from, from + 200).replace(/([.!?]) .*$/, "$1"), 200);
  };
  const SIGN_OUT =
    /^(sign|log) ?-?(out|off)$|^cerrar sesi[oó]n$|^(salir|d[eé]connexion|abmelden|ausloggen|sair)$/i;
  /** The site goes on somewhere else: a link in an e-mail opens in the person's own browser, not here. */
  const MAILED =
    /(check|open) your (e-?mail|inbox|mail)|(sent|e-?mailed) (you )?(an?|the) ([\w-]+ ){0,3}(link|e-?mail)|magic link|(revisa|mira|comprueba|abre) tu (correo|bandeja|buz[oó]n|e-?mail)|(hemos|he) enviado un ([a-záéíóúñ]+ ){0,3}(enlace|correo|e-?mail)|te enviamos un ([a-záéíóúñ]+ ){0,3}(enlace|correo|e-?mail)/i;
  const LOADING =
    /loading|please wait|just a moment|one moment|redirecting|signing (you )?in|logging (you )?in|cargando|espera|un momento|redirigiendo|iniciando sesi[oó]n|entrando/i;
  /** Leave to use the account for another app is the person's own decision, never a "stay signed in". */
  const CONSENT =
    /\baccess\b|\ballow\b|permission|authori[sz]|\bgrant\b|wants to|would like to|\bconsent|\bacceso\b|\bacceder\b|permiso|permitir|autoriz|consentimiento/i;
  const CONSENT_PATH = /consent|oauth|authori[sz]e|grant|permission/i;
  const SENT =
    /sent|texted|emailed|code to|ending in|enter the|enviad|enviamos|mandad|terminad[oa] en|introduce|escribe el|[•*]{2,}/i;
  const REMEMBER =
    /remember (me|this)|keep me (signed|logged)|stay (signed|logged)|trust this|don.t ask (me )?again|recordar(me)?|mantener (mi |la )?sesi[oó]n|no (volver a )?preguntar|confiar en este/i;

  const clip = (s, n) => {
    const t = String(s ?? "")
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const styleOf = (el) => getComputedStyle(el);
  const visible = (el) => {
    if (!el?.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false;
    const cs = styleOf(el);
    if (cs.visibility !== "visible" || cs.display === "none") return false;
    for (let n = el; n; n = n.parentElement ?? n.getRootNode()?.host ?? null) {
      const s = styleOf(n);
      if (s.display === "none" || Number(s.opacity) < 0.05) return false;
      if (n.getAttribute("aria-hidden") === "true" || n.hasAttribute("inert")) return false;
    }
    return true;
  };
  const all = (root = document, out = []) => {
    for (const el of root.querySelectorAll("*")) {
      out.push(el);
      if (el.shadowRoot) all(el.shadowRoot, out);
    }
    return out;
  };
  const contains = (parent, el) => {
    for (let n = el; n; n = n.parentNode ?? n.host ?? null) if (n === parent) return true;
    return false;
  };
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
  const TEXT_TYPES = new Set(["text", "email", "tel", "number", "password", ""]);
  const isTextInput = (el) =>
    el.localName === "input" &&
    TEXT_TYPES.has((el.getAttribute("type") ?? "").toLowerCase()) &&
    !el.disabled &&
    !el.readOnly;
  const autocomplete = (el) => (el.getAttribute("autocomplete") ?? "").toLowerCase();

  /** The open modal dialog, when it holds the inputs; else the document. */
  const scopeOf = (nodes) => {
    const dialogs = nodes.filter(
      (el) =>
        (el.localName === "dialog" ? el.open : false) ||
        el.getAttribute("role") === "dialog" ||
        el.getAttribute("aria-modal") === "true",
    );
    const open = dialogs.filter(
      (d) =>
        visible(d) && nodes.some((el) => contains(d, el) && (isTextInput(el) || el.localName === "button")),
    );
    return open.at(-1) ?? null;
  };

  /**
   * A masked field is a password only when nothing says it is a code: what is taken for a password may be saved, and a
   * code never is.
   */
  const maskedCode = (el, words) => {
    if (STRICT_CODE.test(words)) return true;
    if (/current-password|new-password/.test(autocomplete(el))) return false;
    const label = labelOf(el);
    if (PASSWORD.test(label)) return false;
    if (CODE.test(label)) return true;
    if (PASSWORD.test(words)) return false;
    return CODE.test(words) || el.inputMode === "numeric" || (el.maxLength > 0 && el.maxLength <= 8);
  };
  const isCode = (el) => {
    if (/one-time-code/.test(autocomplete(el))) return true;
    const words = wordsOf(el);
    if (NOT_CODE.test(words) || CAPTCHA.test(words)) return false;
    if (el.type === "password") return maskedCode(el, words);
    if (/username|email/.test(autocomplete(el)) || el.type === "email") return false;
    return CODE.test(words);
  };
  const isUser = (el) =>
    el.type !== "password" &&
    (/\b(username|email|tel)\b/.test(autocomplete(el)) || el.type === "email" || USER.test(wordsOf(el)));

  /** Runs of four or more one-character boxes in a row: one code. */
  const splitCode = (inputs) => {
    let best = [];
    let run = [];
    for (const el of inputs) {
      if (el.maxLength === 1) run.push(el);
      else run = [];
      if (run.length > best.length) best = [...run];
    }
    return best.length >= 4 ? best : [];
  };

  /**
   * A field only the person's card fills: a password, a one-time code or anything the page masks. Stricter than the
   * step reader (a tracking code is not one), because the bot is refused here.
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
  /** Password fields seen here: "show password" turns one into a plain field. */
  const known = new WeakSet();
  const secret = (el) => {
    if (!el?.isConnected || !(/^(input|textarea|select)$/.test(el.localName) || el.isContentEditable))
      return false;
    if (el.type === "password") known.add(el);
    if (known.has(el) || /current-password|new-password|one-time-code/.test(autocomplete(el))) return true;
    const masked = styleOf(el).webkitTextSecurity;
    if (masked && masked !== "none") return true;
    if (el.localName === "input" && !TEXT_TYPES.has((el.getAttribute("type") ?? "").toLowerCase()))
      return false;
    const words = wordsOf(el)
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[_-]+/g, " ");
    const group = groupOf(el);
    const around = clip((group === document ? document.body : group)?.innerText, 600);
    if (oneCharacter(el) && /\bpin\b|memorable/i.test(around)) return true;
    if (oneCharacter(el) && PASSWORD.test(around)) return true;
    if (el.localName === "select") return false;
    if (PASSWORD.test(words.replace(NOT_PASSWORD, " "))) return true;
    if ([labelOf(el), el.getAttribute("name"), el.id].some((s) => JUST_PIN.test((s ?? "").trim())))
      return true;
    if (NOT_CODE.test(words)) return false;
    if (SECRET_CODE.test(words)) return true;
    // Any other code, where the page signs someone in or says that it sent one: the step reader asks the person for it.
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
    return el.maxLength === 1 && splitCode(Array.from(group.querySelectorAll("input"))).includes(el);
  };

  const groupOf = (el) => {
    if (el.form) return el.form;
    for (let n = el.parentElement; n; n = n.parentElement) {
      if (
        n.getAttribute("role") === "form" ||
        n.getAttribute("role") === "dialog" ||
        n.localName === "dialog"
      )
        return n;
    }
    return document;
  };

  const submitOf = (group, fields, nodes) => {
    const buttons = nodes.filter(
      (el) =>
        (el.localName === "button" ||
          (el.localName === "input" && /^(submit|button|image)$/.test(el.type)) ||
          el.getAttribute("role") === "button") &&
        visible(el),
    );
    const own = buttons.filter((b) =>
      group instanceof HTMLFormElement ? b.form === group || contains(group, b) : contains(group, b),
    );
    const usable = (b) => !NOT_SUBMIT.test(buttonText(b));
    const typed = own.filter((b) => b.type === "submit" && usable(b));
    const named = own.filter((b) => usable(b) && (NEXT.test(buttonText(b)) || LOGIN.test(buttonText(b))));
    const after = (list) => {
      const last = fields.at(-1);
      return (
        list.find((b) => last && last.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ??
        list[0] ??
        null
      );
    };
    return after(typed.filter((b) => named.includes(b))) ?? after(typed) ?? after(named);
  };

  const errorIn = (nodes, inputs, re = ERROR, anywhere = true) => {
    const marked = nodes.filter((el) => {
      const role = el.getAttribute("role");
      const live = el.getAttribute("aria-live");
      const cls = typeof el.className === "string" ? el.className : "";
      return (
        role === "alert" ||
        live === "assertive" ||
        live === "polite" ||
        /error|invalid|danger|alert|warning/i.test(cls) ||
        /error/i.test(el.id)
      );
    });
    for (const i of inputs) marked.unshift(...byIds(i, "aria-errormessage"), ...byIds(i, "aria-describedby"));
    for (const el of marked) {
      if (!visible(el)) continue;
      const t = textOf(el);
      if (t.length >= 3 && t.length <= 240 && re.test(t)) return clip(t, 200);
    }
    if (!anywhere) return null;
    // No markup says it: a short leaf text that reads as a rejection.
    for (const el of nodes) {
      if (el.childElementCount > 0 || /^(script|style|input|button|a|option|label)$/.test(el.localName))
        continue;
      const t = clip(el.textContent, 220);
      if (t.length >= 8 && t.length <= 200 && re.test(t) && visible(el)) return clip(t, 200);
    }
    return null;
  };

  const headingIn = (nodes) =>
    clip(
      nodes
        .filter(
          (el) => (/^h[1-3]$/.test(el.localName) || el.getAttribute("role") === "heading") && visible(el),
        )
        .map(textOf)
        .find((t) => t.length > 1) ?? "",
      120,
    );
  const sentenceIn = (nodes, re) => {
    for (const el of nodes) {
      if (/^(script|style|button|a|option|label|h1|h2|h3|input)$/.test(el.localName)) continue;
      if (el.querySelector?.("input,button,form,p,div")) continue;
      const t = textOf(el);
      if (t.length >= 8 && t.length <= 240 && re.test(t) && visible(el)) return clip(t, 160);
    }
    return "";
  };
  const numberIn = (nodes) => {
    let best = null;
    let size = 19;
    for (const el of nodes) {
      if (el.childElementCount > 0) continue;
      const t = (el.textContent ?? "").trim();
      if (!/^\d{1,3}$/.test(t) || !visible(el)) continue;
      const px = Number.parseFloat(styleOf(el).fontSize);
      if (px > size) {
        size = px;
        best = t;
      }
    }
    return best;
  };

  const clickables = (nodes) =>
    nodes.filter(
      (el) =>
        (/^(button|a)$/.test(el.localName) ||
          (el.localName === "input" && /^(submit|button|radio)$/.test(el.type)) ||
          /^(button|link|radio|option|menuitem)$/.test(el.getAttribute("role") ?? "")) &&
        !el.disabled &&
        el.getAttribute("aria-disabled") !== "true" &&
        (visible(el) || (el.type === "radio" && Array.from(el.labels ?? []).some(visible))) &&
        !el.closest?.("nav, footer, header nav"),
    );
  const optionLabel = (el) =>
    el.type === "radio"
      ? clip(
          Array.from(el.labels ?? [])
            .map(textOf)
            .join(" ") ||
            el.getAttribute("aria-label") ||
            textOf(el.parentElement),
          90,
        )
      : buttonText(el);
  const pick = (list, max) => {
    const seen = new Set();
    const out = [];
    for (const el of list) {
      const label = optionLabel(el);
      if (label.length < 2 || seen.has(label)) continue;
      // An option inside another listed one (a button in a role=link row) is the same choice.
      if (out.some((o) => contains(o.el, el) || contains(el, o.el))) continue;
      seen.add(label);
      out.push({ el, label });
      if (out.length === max) break;
    }
    return out;
  };

  /** What `read` found, with its elements: this document only, replaced by every read. */
  let last = null;
  const doc = Math.random().toString(36).slice(2) + Date.now().toString(36);

  function analyse() {
    const everything = all();
    const dialog = scopeOf(everything);
    const nodes = dialog ? everything.filter((el) => contains(dialog, el)) : everything;
    const inputs = nodes.filter(
      (el) =>
        isTextInput(el) &&
        visible(el) &&
        el.getAttribute("role") !== "searchbox" &&
        !SEARCH.test(el.name ?? ""),
    );
    const heading = headingIn(nodes);
    const main = clip(dialog ? dialog.innerText : document.body?.innerText, 4000);
    const captcha = nodes.some((el) => {
      if (el.localName !== "iframe" || !CAPTCHA_SRC.test(el.src || "")) return false;
      if (el.closest(".grecaptcha-badge") || !visible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 120 && r.height >= 50;
    });
    const captchaInput = inputs.some((el) => CAPTCHA.test(wordsOf(el)));
    const loginContext =
      LOGIN_PATH.test(location.pathname) ||
      LOGIN_HOST.test(location.hostname) ||
      LOGIN.test(heading) ||
      LOGIN.test(clip(document.title, 200));
    const base = { captcha, options: [], error: null, hint: null, number: null, submit: null, fields: [] };
    const others = () =>
      pick(
        clickables(nodes).filter((el) => OTHER_WAY.test(buttonText(el))),
        4,
      );
    const verifyHint = () => clip([heading, sentenceIn(nodes, SENT)].filter(Boolean).join(". "), 200) || null;

    const groups = new Map();
    for (const el of inputs) {
      const g = groupOf(el);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(el);
    }

    // 1. A form with exactly one password to enter.
    const candidates = [];
    let newPassword = false;
    for (const [group, list] of groups) {
      const split = splitCode(list);
      const passwords = list.filter((el) => el.type === "password" && !isCode(el) && !split.includes(el));
      if (passwords.length === 0) continue;
      if (passwords.length > 1 || /new-password/.test(autocomplete(passwords[0]))) {
        newPassword = true;
        continue;
      }
      const password = passwords[0];
      const at = list.indexOf(password);
      const rest = list.filter((el) => el !== password && !CAPTCHA.test(wordsOf(el)));
      const username =
        rest.find((el) => isUser(el) && !isCode(el)) ??
        [...rest].reverse().find((el) => list.indexOf(el) < at && !isCode(el)) ??
        null;
      candidates.push({ group, list, password, username, rest: rest.filter((el) => el !== username) });
    }
    const login = candidates.sort((a, b) => Number(!!b.username) - Number(!!a.username))[0];
    if (login) {
      const split = splitCode(login.rest);
      const fields = [];
      if (login.username) fields.push({ kind: "username", els: [login.username] });
      fields.push({ kind: "password", els: [login.password] });
      if (split.length) fields.push({ kind: "code", els: split });
      for (const el of login.rest)
        if (!split.includes(el) && fields.length < 6)
          fields.push({ kind: isCode(el) ? "code" : "text", els: [el] });
      return {
        ...base,
        kind: login.username ? "credentials" : "password",
        fields,
        options: login.username ? [] : others(),
        hint: login.username ? null : clip(heading, 120) || null,
        error: errorIn(nodes, inputs),
        submit: submitOf(
          login.group,
          fields.flatMap((f) => f.els),
          nodes,
        ),
        group: login.group,
      };
    }

    // 2. A code: one field or a row of one-character boxes.
    const split = splitCode(inputs);
    const code = split.length ? split : inputs.filter(isCode).slice(0, 1);
    if (code.length && !captchaInput) {
      const group = groupOf(code[0]);
      const extra = (groups.get(group) ?? []).filter((el) => !code.includes(el)).slice(0, 4);
      const fields = [
        ...extra.map((el) => ({ kind: isUser(el) ? "username" : "text", els: [el] })),
        { kind: "code", els: code },
      ];
      return {
        ...base,
        kind: "code",
        fields,
        options: others(),
        hint: verifyHint(),
        error: errorIn(nodes, inputs),
        submit: submitOf(group, code, nodes),
        group,
      };
    }

    // 3. Only who you are; the password comes next.
    for (const [group, list] of groups) {
      // A form with a new password creates an account or changes one: never answered here.
      if (list.some((el) => el.type === "password")) continue;
      const user = list.find(isUser) ?? (loginContext && list.length === 1 ? list[0] : null);
      if (!user || CAPTCHA.test(wordsOf(user))) continue;
      const submit = submitOf(group, [user], nodes);
      const words = submit ? buttonText(submit) : "";
      const around = group === document ? heading : clip(group.innerText, 600);
      if (SIGN_UP.test(words) || (SIGN_UP.test(around) && !LOGIN.test(around) && !loginContext)) continue;
      if (!loginContext && !LOGIN.test(words) && !LOGIN.test(around)) continue;
      const fields = [
        { kind: "username", els: [user] },
        ...list
          .filter((el) => el !== user)
          .slice(0, 4)
          .map((el) => ({ kind: "text", els: [el] })),
      ];
      return { ...base, kind: "identifier", fields, error: errorIn(nodes, inputs), submit, group };
    }

    if (captcha || captchaInput) return { ...base, kind: "captcha" };

    // 4. No field to fill: approve elsewhere, answer a question, choose a method.
    if (inputs.length === 0) {
      const buttons = clickables(nodes);
      const head = `${heading} ${main.slice(0, 900)}`;
      const methods = pick(
        buttons.filter((el) => METHOD.test(optionLabel(el)) && !SIGN_UP.test(optionLabel(el))),
        8,
      );
      const radios = methods.filter((o) => o.el.type === "radio");
      if (APPROVE.test(head)) {
        return {
          ...base,
          kind: "approval",
          hint: verifyHint(),
          number: numberIn(nodes),
          options: others(),
          error: errorIn(nodes, []),
        };
      }
      if (CONFIRM.test(head)) {
        const yes = pick(
          buttons.filter((el) => YES_NO.test(optionLabel(el))),
          4,
        );
        if (yes.length > 0) {
          const consent =
            CONSENT.test(main) || CONSENT_PATH.test(location.pathname + location.search) || inputs.length > 0;
          return { ...base, kind: "choice", options: yes, hint: verifyHint(), confirm: !consent };
        }
      }
      if ((VERIFY.test(head) || loginContext) && VERIFY.test(head) && methods.length > 0) {
        const more =
          methods.length === 1
            ? pick(
                buttons.filter((el) => OTHER_WAY.test(optionLabel(el))),
                3,
              )
            : [];
        const options = [...methods, ...more.filter((o) => !methods.some((m) => m.label === o.label))];
        return {
          ...base,
          kind: "choice",
          options,
          hint: verifyHint(),
          error: errorIn(nodes, []),
          submit: radios.length ? submitOf(radios[0].el.form ?? document, [radios.at(-1).el], nodes) : null,
        };
      }
    }

    // 5. A sign-in this reader does not understand: a person finishes it in the live view.
    const frame = nodes.some(
      (el) =>
        el.localName === "iframe" &&
        visible(el) &&
        /login|signin|sign-in|auth|idmsa|sso|account/i.test(el.src || "") &&
        el.getBoundingClientRect().height >= 150,
    );
    const loginButtons = clickables(nodes).some((el) =>
      /(continue|sign ?in|log ?in|continuar|entrar|iniciar sesi[oó]n) (with|con)\b/i.test(buttonText(el)),
    );
    if (newPassword || frame || (LOGIN_PATH.test(location.pathname) && (loginButtons || LOGIN.test(heading))))
      return { ...base, kind: "unknown", error: errorIn(nodes, inputs) };

    // 6. No form. Only a page with something on it, and none of the ways a sign-in stops short, is a way in.
    const short = main.length < 700;
    const empty =
      main === "" &&
      !nodes.some(
        (el) =>
          el.childElementCount === 0 &&
          !/^(script|style|template|noscript|meta|link|title)$/.test(el.localName) &&
          clip(el.textContent, 20).length > 1 &&
          visible(el),
      );
    if (empty || (main.length < 120 && LOADING.test(main))) return { ...base, kind: "none", busy: true };
    if (short && inputs.length === 0 && MAILED.test(main))
      return { ...base, kind: "unknown", hint: verifyHint() };
    const error =
      short || loginContext
        ? (errorIn(nodes, inputs, DEAD_END, short) ??
          errorIn(nodes, inputs, REFUSED, false) ??
          (short ? refusalIn(main, nodes) : null))
        : null;
    return { ...base, kind: "none", error };
  }

  const describe = (s) => {
    const counts = {};
    const fields = s.fields.map((f) => {
      const n = (counts[f.kind] ?? 0) + 1;
      counts[f.kind] = n;
      return {
        id: n === 1 ? f.kind : `${f.kind}${n}`,
        kind: f.kind,
        label: labelOf(f.els[0]).replace(/\s*\*$/, ""),
      };
    });
    const options = s.options.map((o, i) => ({ id: `o${i + 1}`, label: o.label }));
    return {
      kind: s.kind,
      origin: location.origin,
      secure: location.protocol === "https:",
      fields,
      options,
      error: s.error,
      hint: s.hint,
      number: s.number,
      captcha: s.captcha,
      confirm: s.confirm === true,
      busy: s.busy === true,
      doc,
    };
  };
  const read = () => {
    last = analyse();
    return describe(last);
  };

  const setNative = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const write = (el, value) => {
    el.focus({ preventScroll: true });
    setNative.call(el, value);
    el.dispatchEvent(
      new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }),
    );
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    globalThis.__ocw?.mark(el);
  };
  // Through the prototype: a control named `action` hides the form's own property, in this world too.
  const formAction = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "action").get;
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
  const postsSafely = (form, submit, site) => {
    const addresses = form ? [formAction.call(form)] : [];
    const submitters = form ? all().filter((el) => el.form === form) : [];
    for (const el of [submit, ...submitters])
      if (/^(button|input)$/.test(el?.localName) && el.hasAttribute("formaction"))
        addresses.push(el.formAction);
    return addresses.every((a) => /^javascript:/i.test(a) || (URL.canParse(a) && ofSite(a, site)));
  };
  const here = (origin) =>
    window.top === window &&
    location.protocol === "https:" &&
    location.origin === origin &&
    origin !== "null";

  /**
   * Writes the person's values. Refused (nothing written) unless this top-level document's origin is `origin`, over
   * https, its form posts to its own site only, and it still shows the very fields the person answered.
   */
  function fill(origin, values, remember, site) {
    if (!here(origin)) return { ok: false, code: "origin" };
    last = analyse();
    const shown = describe(last);
    const ids = shown.fields.map((f) => f.id);
    const given = Object.keys(values);
    if (given.length === 0 || given.some((id) => !ids.includes(id))) return { ok: false, code: "changed" };
    const target = last.group instanceof HTMLFormElement ? last.group : null;
    if (!postsSafely(target, last.submit, site)) return { ok: false, code: "insecure_form" };
    last.fields.forEach((f, i) => {
      const value = values[ids[i]];
      if (value === undefined) return;
      if (f.kind === "code") {
        const compact = value.replace(/\s+/g, "");
        const one = f.els.length === 1;
        for (const [at, el] of f.els.entries()) write(el, one ? compact : ([...compact][at] ?? ""));
      } else write(f.els[0], value);
    });
    if (remember) {
      const boxes = all().filter(
        (el) => el.localName === "input" && el.type === "checkbox" && !el.checked && !el.disabled,
      );
      for (const box of boxes) {
        const words = `${labelOf(box)} ${box.name ?? ""} ${box.id ?? ""}`;
        const near = target ? box.form === target : true;
        if (near && REMEMBER.test(words) && !SIGN_UP.test(words)) box.click();
      }
    }
    const once = last.fields.flatMap((f, i) =>
      f.kind === "code" &&
      values[ids[i]] !== undefined &&
      f.els.every((el) => el.type !== "password" || STRICT_CODE.test(wordsOf(el)))
        ? [ids[i]]
        : [],
    );
    return { ok: true, captcha: last.captcha, once };
  }

  /** Points at one of the options `read` listed (same place in the list, same words). */
  function choose(origin, id, label) {
    if (!here(origin)) return { ok: false, code: "origin" };
    last = analyse();
    const found = last.options[Number(id.slice(1)) - 1];
    if (!found || found.label !== label) return { ok: false, code: "changed" };
    if (found.el.type === "radio") {
      found.el.click();
      return { ok: true };
    }
    last.submit = found.el;
    return { ok: true };
  }

  /** Where to click: the button's centre, `hit` when nothing covers it; null when this document has none ready. */
  function target() {
    const el = last?.submit;
    if (!el?.isConnected) return null;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return { disabled: true };
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    let top = document.elementFromPoint(x, y);
    while (top?.shadowRoot?.elementFromPoint(x, y) && top.shadowRoot.elementFromPoint(x, y) !== top)
      top = top.shadowRoot.elementFromPoint(x, y);
    return { x, y, hit: !!top && (contains(el, top) || contains(top, el)) };
  }
  const press = () => {
    if (!last?.submit?.isConnected) return false;
    last.submit.click();
    return true;
  };
  /** Focuses the last filled field for an Enter key; false when the page moved the focus elsewhere. */
  const focusLast = () => {
    const el = last?.fields.at(-1)?.els.at(-1);
    if (!el?.isConnected) return false;
    el.focus();
    return el.getRootNode().activeElement === el;
  };

  /** A click that picks from such a list: an option of it, or the open list itself. */
  const secretPick = (el) => {
    const list = (el?.nodeType === 3 ? el.parentElement : el)?.closest?.("select");
    return !!list && (el !== list || list.multiple || list.size > 1) && secret(list);
  };

  globalThis.__ocwSignIn = {
    secret,
    secretPick,
    read,
    fill,
    choose,
    target,
    press,
    focusLast,
    doc: () => doc,
  };
}
/* c8 ignore stop */

const POLL_MS = 350;
const SETTLE_MS = 20_000;
const NONE_POLLS = 6;
const SAME_MS = 7_000;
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

const sameQuestion = (a, b) =>
  a.kind === b.kind &&
  JSON.stringify(a.fields) === JSON.stringify(b.fields) &&
  JSON.stringify(a.options) === JSON.stringify(b.options) &&
  a.number === b.number;

/**
 * The sign-in driver over one page. `world(ctx)` resolves the isolated world's execution context of the current
 * top-level document; `click(x, y)` and `enter()` are real input events.
 */
export function createSignInDriver({ cdp, world, click, enter, loading }) {
  async function call(fn, args = []) {
    const contextId = await world();
    await cdp.send("Runtime.evaluate", { contextId, expression: `(${installSignInWorld})()` });
    const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
      executionContextId: contextId,
      functionDeclaration: `function (...args) { return __ocwSignIn.${fn}(...args); }`,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error("the sign-in reader failed");
    return result?.value;
  }

  /** `read` that starts over when a navigation replaces the document under it. */
  async function read() {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call("read");
      } catch (err) {
        if (attempt >= 5) throw err;
        await sleep(200);
      }
    }
  }

  /** A page that never finished loading is not a way in. */
  const certain = (step) => (step.busy ? { ...step, kind: "unknown" } : step);

  /**
   * What the page asks once it stopped moving. After an answer (`before`), the same question in the same document is
   * only believed after a while (the page is still sending it), a new one after two equal reads, "nothing" after six.
   */
  async function settled(before = null, maxMs = SETTLE_MS) {
    const started = Date.now();
    let prev = null;
    let equal = 0;
    for (;;) {
      const step = loading() ? null : await read().catch(() => null);
      if (step) {
        equal =
          prev && prev.doc === step.doc && sameQuestion(prev, step) && prev.error === step.error
            ? equal + 1
            : 0;
        prev = step;
        const unchanged =
          before && step.doc === before.doc && sameQuestion(before, step) && step.error === before.error;
        const waited = Date.now() - started;
        const enough = step.kind === "none" || step.kind === "unknown" ? NONE_POLLS : 1;
        // A page still on its way ("Signing you in…") says nothing yet.
        if (!step.busy && (unchanged ? waited >= SAME_MS : equal >= enough)) return step;
      }
      if (Date.now() - started >= maxMs) return certain(prev ?? (await read()));
      await sleep(POLL_MS);
    }
  }

  async function submit() {
    const doc = await call("doc");
    for (let i = 0; i < 12; i += 1) {
      if ((await call("doc").catch(() => null)) !== doc) return;
      const at = await call("target").catch(() => null);
      if (at === null) {
        if (await call("focusLast").catch(() => false)) await enter();
        return;
      }
      if (!at.disabled) {
        if (at.hit) await click(at.x, at.y);
        else await call("press");
        return;
      }
      // A framework enables the button once it saw the values.
      await sleep(200);
    }
    if (await call("focusLast").catch(() => false)) await enter();
  }

  return {
    read: () => settled(null, 6_000),
    check: async () => certain(await read()),
    /** `{ ok: false, code }`, or the next step the page shows. */
    async fill({ origin, values, remember, site }) {
      const before = await read();
      const wrote = await call("fill", [origin, values, remember === true, site ?? null]);
      if (!wrote?.ok) return { ok: false, code: wrote?.code ?? "changed" };
      // A person must answer the CAPTCHA first: what they typed stays in the page, nothing is sent.
      const { once } = wrote;
      if (wrote.captcha) return { ok: true, once, step: { ...(await read()), kind: "captcha" } };
      await sleep(250);
      await submit().catch(() => {});
      return { ok: true, once, step: await settled(before) };
    },
    async choose({ origin, optionId, label }) {
      const before = await read();
      const found = await call("choose", [origin, optionId, label]);
      if (!found?.ok) return { ok: false, code: found?.code ?? "changed" };
      await sleep(100);
      await submit().catch(() => {});
      return { ok: true, step: await settled(before) };
    },
  };
}
