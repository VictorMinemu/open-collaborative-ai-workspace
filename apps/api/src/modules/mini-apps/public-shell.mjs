// Fixed outer page. Only the opener keeps the link and one submission attempt, in memory.
const handlePattern = /^[A-Za-z0-9_-]{43}$/;
const unavailable = "This link is unavailable.";
const alias = "public";
const plain = (v) => v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
const shape = (v, keys) =>
  plain(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const fits = (v, max) => {
  try {
    return new TextEncoder().encode(JSON.stringify(v)).length <= max;
  } catch {
    return false;
  }
};
const hasHandle = (v) => typeof v === "string" && handlePattern.test(v);
export function readPublicHandle(fragment) {
  return typeof fragment === "string" && fragment[0] === "#" && hasHandle(fragment.slice(1))
    ? fragment.slice(1)
    : null;
}
function tree(fields, form) {
  const view = [{ tag: "section", parent: null, alias }];
  function node(parent, tag, props = {}) {
    view.push({ parent, tag, ...props });
    return view.length - 1;
  }
  function content(parent, text) {
    node(parent, "#text", { text });
  }
  if (form) {
    for (const f of fields) {
      const label = node(0, "label");
      content(label, f.label + (f.required ? " (required)" : ""));
      const props = { op: "input", field: f.id };
      if (f.type === "choice") node(label, "select", props);
      else if (f.type === "text" && f.maxLength > 120) node(label, "textarea", props);
      else node(label, "input", { ...props, type: f.type === "boolean" ? "checkbox" : f.type });
    }
    content(node(0, "button", { op: "create" }), "Review answers");
  } else {
    const item = node(node(0, "ul", { op: "query" }), "li");
    for (const f of fields) {
      const entry = node(item, "p");
      content(node(entry, "strong"), f.label + " ");
      node(entry, "span", { op: "value", field: f.id });
      content(node(entry, "span", { op: "missing", field: f.id }), "—");
    }
  }
  return view;
}

/** The viewer gets one fixed display, synthetic local IDs and no authority to dereference them. */
export function publicFrame(data, correlation, theme) {
  const p = data?.projection;
  const form = p?.mode === "submit";
  if (
    !shape(data, form ? ["projection", "approvedAt", "attempt"] : ["projection", "approvedAt"]) ||
    (form ? !hasHandle(data.attempt) : p?.mode !== "read") ||
    !fits(data, 2097152) ||
    !shape(p, ["mode", "title", "destination", "expiresAt", "fields", ...(form ? [] : ["rows"])]) ||
    !Array.isArray(p.fields) ||
    p.fields.length < 1 ||
    p.fields.length > 32 ||
    !p.fields.every((f) => plain(f) && f.writable === form && !Object.hasOwn(f, "default")) ||
    typeof p.title !== "string" ||
    typeof p.destination !== "string" ||
    !Number.isFinite(Date.parse(data.approvedAt)) ||
    !(Date.parse(p.expiresAt) > Date.now())
  )
    throw new Error(unavailable);
  const id = () => crypto.randomUUID();
  const scope = { appId: id(), releaseId: id(), generation: 1, digest: (id() + id()).replaceAll("-", "") };
  const collection = {
    alias,
    label: p.destination,
    fields: p.fields,
    mode: "shared",
    operations: [form ? "create" : "query"],
  };
  const pages = {};
  if (!form) {
    if (!Array.isArray(p.rows) || p.rows.length < 1 || p.rows.length > 50) throw new Error(unavailable);
    pages[alias] = {
      kind: "page",
      rows: p.rows.map((values) => ({
        id: id(),
        version: 1,
        untrusted: true,
        own: false,
        editable: false,
        values,
      })),
    };
  }
  const message = {
    kind: "init",
    abi: 1,
    correlation,
    theme,
    mode: form ? "submit" : "copy",
    snapshot: { scope, collections: [collection], pages, view: tree(p.fields, form) },
  };
  if (!fits(message, 2097152)) throw new Error(unavailable);
  return message;
}

function validValue(f, v) {
  switch (f.type) {
    case "text":
      return (
        typeof v === "string" &&
        v.isWellFormed() &&
        !v.includes("\0") &&
        v.length <= f.maxLength &&
        (!f.required || !!v.trim())
      );
    case "choice":
      return typeof v === "string" && f.choices.includes(v);
    case "boolean":
      return typeof v === "boolean";
    case "number":
      return Number.isFinite(v) && v >= f.min && v <= f.max && Number(v.toFixed(f.precision)) === v;
    case "date":
      return (
        typeof v === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(v) &&
        !v.startsWith("0000") &&
        Number.isFinite(Date.parse(v)) &&
        new Date(v).toISOString().slice(0, 10) === v
      );
    default:
      return false;
  }
}
export function publicSubmission(init, value, seq) {
  const scope = init.snapshot.scope;
  if (
    init.mode !== "submit" ||
    !fits(value, 65536) ||
    !shape(value, ["kind", "abi", "correlation", "scope", "seq", "call"]) ||
    value.kind !== "request" ||
    value.abi !== 1 ||
    value.correlation !== init.correlation ||
    value.seq !== seq ||
    !shape(value.scope, Object.keys(scope)) ||
    !Object.keys(scope).every((k) => value.scope[k] === scope[k])
  )
    return null;
  const call = value.call;
  if (
    !shape(call, ["op", "alias", "values"]) ||
    call.op !== "ocw.db.create" ||
    call.alias !== alias ||
    !plain(call.values) ||
    !fits(call.values, 32768)
  )
    return null;
  const fields = init.snapshot.collections[0].fields;
  if (!fields.every((f) => !f.required || Object.hasOwn(call.values, f.id))) return null;
  if (
    !Object.entries(call.values).every(([id, v]) => {
      const f = fields.find((x) => x.id === id);
      return !!f && f.writable && validValue(f, v);
    })
  )
    return null;
  return call.values;
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
// A completed request belongs to one foreground transition. A second
// background/foreground cycle must wait for its own current authorization.
export function visibilityGuard(hidden, mask, check, reveal, fail) {
  let generation = 0;
  return async () => {
    const current = ++generation;
    mask();
    if (hidden()) return;
    try {
      await check();
      if (generation === current && !hidden()) reveal();
    } catch {
      if (generation === current) fail();
    }
  };
}
function start() {
  const main = document.querySelector("main");
  let handle = readPublicHandle(location.hash);
  try {
    history.replaceState(null, "", location.pathname);
  } catch {
    handle = null;
  }
  if (!handle || window.parent !== window || !navigator.onLine) {
    main.replaceChildren(element("p", unavailable));
    return;
  }
  const correlation = crypto.randomUUID();
  const requests = new AbortController();
  let frame, port, init, attempt, expiry, heartbeat, deadline, handshake, dialog;
  let open = true,
    busy = false,
    seq = 1;
  const target = document.body.dataset.exchange;
  function clear(message = unavailable) {
    if (!open) return;
    open = false;
    handle = null;
    attempt = null;
    init = null;
    window.removeEventListener("message", hello);
    requests.abort();
    clearTimeout(heartbeat);
    clearTimeout(deadline);
    clearTimeout(handshake);
    port?.close();
    port = null;
    dialog?.close();
    dialog?.remove();
    dialog = null;
    frame?.remove();
    frame = null;
    const status = element("p", message);
    status.setAttribute("role", "status");
    main.replaceChildren(status);
    main.hidden = false;
  }
  const close = () => clear();
  async function post(op, extra = {}) {
    if (!open || !handle || !navigator.onLine || Date.now() >= expiry) throw new Error(unavailable);
    const response = await fetch(target, {
      method: "POST",
      mode: "same-origin",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.any([requests.signal, AbortSignal.timeout(4000)]),
      body: JSON.stringify({ op, handle, ...extra }),
    });
    if (!open || !response.ok || response.redirected) throw new Error(unavailable);
    const result = await response.json();
    if (!open || Date.now() >= expiry) throw new Error(unavailable);
    return result;
  }
  async function check() {
    const result = await post("check");
    if (!shape(result, ["active"]) || result.active !== true) throw new Error(unavailable);
  }
  function schedule() {
    clearTimeout(deadline);
    clearTimeout(heartbeat);
    deadline = setTimeout(close, Math.min(15000, expiry - Date.now()));
    heartbeat = setTimeout(() => {
      check().then(schedule, close);
    }, 9500);
  }
  function confirm(values, number) {
    const panel = element("dialog");
    dialog = panel;
    const heading = element("h2", "Submit your answers?");
    heading.id = "confirm-heading";
    panel.setAttribute("aria-labelledby", heading.id);
    const fields = element("dl");
    const destination = init.snapshot.collections[0];
    for (const f of destination.fields) {
      if (!Object.hasOwn(values, f.id)) continue;
      const v = values[f.id];
      fields.append(
        element("dt", f.label),
        element("dd", typeof v === "boolean" ? (v ? "Yes" : "No") : String(v)),
      );
    }
    const info = element(
      "p",
      "Your answers will go to " + destination.label + ". You cannot view answers after submitting.",
    );
    const buttons = element("div");
    const cancel = element("button", "Go back"),
      submit = element("button", "Submit");
    const note = element("p");
    note.setAttribute("role", "status");
    buttons.append(cancel, submit);
    panel.append(heading, info, fields, note, buttons);
    let sending = false,
      sent = false;
    function back() {
      if (sending || !open) return;
      if (sent) {
        close();
        return;
      }
      panel.close();
      panel.remove();
      dialog = null;
      busy = false;
      port.postMessage({
        kind: "reply",
        abi: 1,
        scope: init.snapshot.scope,
        correlation,
        seq: number,
        result: { kind: "error", code: "cancelled" },
      });
      frame.focus();
    }
    panel.oncancel = (e) => {
      e.preventDefault();
      back();
    };
    cancel.onclick = back;
    submit.onclick = async () => {
      if (sending || !open) return;
      sending = true;
      submit.disabled = true;
      cancel.disabled = true;
      note.textContent = "Checking the link…";
      try {
        await check();
        if (!open) return;
        sent = true;
        note.textContent = "Submitting…";
        const result = await post("submit", { attempt, values });
        if (!shape(result, ["submitted"]) || result.submitted !== true) return close();
        clear("Submitted");
      } catch (error) {
        // A timed-out write may have succeeded. Keep the exact attempt, never reopen the form.
        if (!sent || !open || !navigator.onLine || error?.name !== "TimeoutError") return close();
        try {
          await check();
        } catch {
          return close();
        }
        if (!open) return;
        sending = false;
        cancel.disabled = false;
        submit.disabled = false;
        cancel.textContent = "Close";
        submit.textContent = "Retry submission";
        note.textContent = "We couldn’t confirm delivery. Retry with the same answers.";
      }
    };
    main.append(panel);
    panel.hidden = main.hidden;
    panel.showModal();
    cancel.focus();
  }
  async function receive(event) {
    for (const extra of event.ports) extra.close();
    if (event.ports.length || busy || !open || !init) return close();
    const data = publicSubmission(init, event.data, seq);
    if (!data) return close();
    busy = true;
    await check();
    if (open) confirm(data, seq++);
  }
  function hello(event) {
    if (!open || !frame || event.source !== frame.contentWindow) return;
    if (
      port ||
      event.origin !== "null" ||
      event.ports.length !== 1 ||
      !shape(event.data, ["kind", "abi", "correlation"]) ||
      event.data.kind !== "hello" ||
      event.data.abi !== 1 ||
      event.data.correlation !== correlation
    ) {
      for (const extra of event.ports) extra.close();
      return close();
    }
    clearTimeout(handshake);
    port = event.ports[0];
    port.onmessage = (event) => {
      receive(event).catch(close);
    };
    port.onmessageerror = close;
    port.postMessage(init);
  }
  async function begin() {
    const data = await post("open");
    if (!open) return;
    init = publicFrame(
      data,
      correlation,
      matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    );
    const p = data.projection;
    const form = init.mode === "submit";
    attempt = data.attempt;
    expiry = Date.parse(p.expiresAt);
    const approved = new Intl.DateTimeFormat("en", { dateStyle: "long" }).format(new Date(data.approvedAt));
    const heading = element("h1", p.title);
    const type = element("p", form ? "Submit-only form" : "Public copy");
    const caption = element(
      "p",
      form
        ? "To " + p.destination + ". You cannot view answers."
        : "Approved " + approved + " · This copy does not update.",
    );
    frame = document.createElement("iframe");
    frame.title = form ? "Form fields" : "Read-only entries";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("credentialless", "");
    frame.referrerPolicy = "no-referrer";
    frame.src = document.body.dataset.viewer + "#public." + correlation;
    let loaded = false;
    frame.onload = () => {
      if (loaded) close();
      loaded = true;
    };
    frame.onerror = close;
    window.addEventListener("message", hello);
    handshake = setTimeout(close, 5000);
    main.replaceChildren(type, heading, caption, frame);
    schedule();
    if (document.hidden || main.hidden) void visibility();
  }
  for (const event of ["pagehide", "offline", "hashchange", "popstate"])
    window.addEventListener(event, close, { once: true });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) close();
  });
  const visibility = visibilityGuard(
    () => document.hidden || !open || !init,
    () => {
      main.hidden = true;
      if (dialog) dialog.hidden = true;
    },
    check,
    () => {
      main.hidden = false;
      if (dialog) dialog.hidden = false;
      schedule();
    },
    close,
  );
  document.addEventListener("visibilitychange", () => {
    if (open) void visibility();
  });
  begin().catch(close);
}
if (typeof window !== "undefined") start();
