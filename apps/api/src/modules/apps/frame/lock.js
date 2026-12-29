// ADR-0169. The first script of every mini app. It closes the ways out that no response header covers: WebRTC, and
// elements that connect without a request the policy sees. App code runs later in the same realm and may replace any
// built-in method, so nothing below calls one after this script ends. e2e/tests/app-isolation.spec.ts attacks it.
(() => {
  const w = globalThis,
    D = Object.defineProperty,
    call = Reflect.apply,
    Str = String,
    Err = TypeError;
  for (const k of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "RTCDataChannel",
    "WebTransport",
    "XSLTProcessor",
    "DOMParser",
    "XMLHttpRequest",
  ])
    delete w[k];
  const fixed = (o, k, value) =>
    D(o, k, { __proto__: null, configurable: false, enumerable: true, writable: false, value });
  const lower = { __proto__: null },
    U = "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    L = "abcdefghijklmnopqrstuvwxyz",
    N = "0123456789-";
  for (let i = 0; i < 26; i++) lower[U[i]] = lower[L[i]] = L[i];
  for (let i = 0; i < 11; i++) lower[N[i]] = N[i];
  const refused = {
    __proto__: null,
    link: 1,
    iframe: 1,
    frame: 1,
    frameset: 1,
    object: 1,
    embed: 1,
    portal: 1,
    fencedframe: 1,
    meta: 1,
    base: 1,
  };
  const nameAt = (s, i) => {
    let name = "";
    for (; i < s.length; i++) {
      if (s[i] === ":") name = "";
      else if (lower[s[i]] === undefined) break;
      else name += lower[s[i]];
    }
    return name;
  };
  const clean = (v) => {
    const s = Str(v);
    let out = "";
    for (let i = 0; i < s.length; i++) {
      out += s[i] === "<" && refused[nameAt(s, s[i + 1] === "/" ? i + 2 : i + 1)] ? "&lt;" : s[i];
    }
    return out;
  };
  // Fail closed: a name with a prefix or any unusual character is refused, so no reading of it can differ from the browser's.
  const allowed = (s) => {
    for (let i = 0; i < s.length; i++) if (lower[s[i]] === undefined) return false;
    return !refused[nameAt(s, 0)];
  };
  const doc = Document.prototype;
  const guard = (k, at) => {
    const native = doc[k];
    fixed(doc, k, function (a, b) {
      const name = Str(at ? b : a);
      if (!allowed(name)) throw new Err("This element is not available in a mini app: " + name);
      return at ? call(native, this, [a, name]) : call(native, this, [name]);
    });
  };
  guard("createElement", 0);
  guard("createElementNS", 1);
  const none = (o, ks) => {
    if (o) for (const k of ks) if (k in o) fixed(o, k, undefined);
  };
  none(doc, ["write", "writeln", "open"]);
  // It names its own root element.
  none(DOMImplementation.prototype, ["createDocument"]);
  none(Element.prototype, ["setHTML", "setHTMLUnsafe"]);
  none(w.ShadowRoot && ShadowRoot.prototype, ["setHTML", "setHTMLUnsafe"]);
  none(Document, ["parseHTML", "parseHTMLUnsafe"]);
  if (w.CustomElementRegistry) {
    const define = CustomElementRegistry.prototype.define;
    fixed(CustomElementRegistry.prototype, "define", function (n, c) {
      return call(define, this, [n, c]);
    });
  }
  // Where Trusted Types is missing, page.ts filters the author's markup with this before it is shown.
  fixed(w, "__ocwClean", clean);
  if (w.trustedTypes) w.trustedTypes.createPolicy("default", { createHTML: clean });
})();
