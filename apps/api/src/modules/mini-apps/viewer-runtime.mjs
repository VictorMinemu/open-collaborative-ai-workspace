// Fixed first-party ABI 1. All data, including literal text, arrives on the single private port.
const tags = new Set([
  "section",
  "h1",
  "h2",
  "h3",
  "p",
  "strong",
  "small",
  "span",
  "label",
  "input",
  "textarea",
  "select",
  "option",
  "button",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
  "td",
  "th",
  "#text",
]);
const bindings = new Set([
  "query",
  "get",
  "count",
  "month",
  "date",
  "select",
  "value",
  "missing",
  "when",
  "input",
  "create",
  "update",
  "delete",
  "next",
]);
const verbs = new Set(["query", "get", "count", "create", "update", "delete", "subscribe", "export"]);
const id = (v) =>
  typeof v === "string" && /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(v);
const name = (v) =>
  typeof v === "string" &&
  /^[a-z][a-z0-9_]{0,39}$/.test(v) &&
  v !== "prototype" &&
  !Object.hasOwn(Object.prototype, v);
const label = (v) => typeof v === "string" && v.length > 0 && v.length <= 120;
const plain = (v) => v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
const bounded = (v, n) => Array.isArray(v) && v.length <= n;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const fit = (v, n) => {
  try {
    return new TextEncoder().encode(JSON.stringify(v)).length <= n;
  } catch {
    return false;
  }
};
function shape(v, required, optional = []) {
  return (
    plain(v) &&
    required.every((k) => Object.hasOwn(v, k)) &&
    Object.keys(v).every((k) => required.includes(k) || optional.includes(k))
  );
}
function scope(v) {
  return (
    shape(v, ["appId", "releaseId", "generation", "digest"]) &&
    id(v.appId) &&
    id(v.releaseId) &&
    positive(v.generation) &&
    typeof v.digest === "string" &&
    /^[a-f0-9]{64}$/.test(v.digest)
  );
}
function field(v) {
  if (
    !plain(v) ||
    !name(v.id) ||
    !label(v.label) ||
    typeof v.required !== "boolean" ||
    typeof v.writable !== "boolean"
  )
    return false;
  const keys = ["id", "label", "type", "required", "writable"];
  switch (v.type) {
    case "choice":
      return (
        shape(v, [...keys, "choices"]) &&
        bounded(v.choices, 64) &&
        v.choices.length > 0 &&
        v.choices.every(label)
      );
    case "text":
      return shape(v, [...keys, "maxLength"]) && positive(v.maxLength) && v.maxLength <= 32768;
    case "date":
    case "boolean":
      return shape(v, keys);
    case "number":
      return (
        shape(v, [...keys, "min", "max", "precision"]) &&
        Number.isFinite(v.min) &&
        Number.isFinite(v.max) &&
        v.min <= v.max &&
        Number.isInteger(v.precision) &&
        v.precision >= 0 &&
        v.precision <= 6
      );
    default:
      return false;
  }
}
function collection(v) {
  return (
    shape(v, ["alias", "label", "mode", "fields", "operations"]) &&
    name(v.alias) &&
    label(v.label) &&
    ["personal", "shared", "edit_own"].includes(v.mode) &&
    bounded(v.fields, 32) &&
    v.fields.every(field) &&
    new Set(v.fields.map((f) => f.id)).size === v.fields.length &&
    bounded(v.operations, 8) &&
    v.operations.every((op) => verbs.has(op))
  );
}
function value(f, v) {
  switch (f.type) {
    case "text":
      return typeof v === "string" && v.length <= f.maxLength && (!f.required || v.trim().length > 0);
    case "date":
      return (
        typeof v === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(v) &&
        Number.isFinite(Date.parse(v)) &&
        new Date(v).toISOString().slice(0, 10) === v
      );
    case "choice":
      return f.choices.includes(v);
    case "boolean":
      return typeof v === "boolean";
    case "number":
      return Number.isFinite(v) && f.min <= v && v <= f.max && Number(v.toFixed(f.precision)) === v;
    default:
      return false;
  }
}
function row(c, r) {
  return (
    shape(r, ["id", "version", "values", "own", "editable", "untrusted"]) &&
    id(r.id) &&
    positive(r.version) &&
    r.untrusted === true &&
    typeof r.editable === "boolean" &&
    typeof r.own === "boolean" &&
    plain(r.values) &&
    Object.entries(r.values).every(
      ([key, v]) => name(key) && c.fields.some((f) => f.id === key && value(f, v)),
    )
  );
}
function page(c, v) {
  return (
    c &&
    shape(v, ["kind", "rows"], ["count", "cursor"]) &&
    v.kind === "page" &&
    bounded(v.rows, 50) &&
    v.rows.every((r) => row(c, r)) &&
    (v.count === undefined ||
      (c.operations.includes("count") && Number.isSafeInteger(v.count) && v.count >= 0)) &&
    (v.cursor === undefined || (typeof v.cursor === "string" && /^[\w-]{43}$/.test(v.cursor)))
  );
}
function tree(nodes) {
  if (!bounded(nodes, 1024) || nodes.length === 0) return false;
  const ancestry = [];
  return nodes.every((n, i) => {
    if (
      !shape(n, ["tag", "parent"], ["op", "alias", "text", "type", "field"]) ||
      !tags.has(n.tag) ||
      (n.tag === "#text" ? typeof n.text !== "string" || n.text.length > 262144 : n.text !== undefined) ||
      (n.op !== undefined && !bindings.has(n.op)) ||
      (n.type !== undefined && !["text", "date", "month", "number", "checkbox"].includes(n.type)) ||
      (n.alias !== undefined && !name(n.alias)) ||
      (n.field !== undefined && !name(n.field))
    )
      return false;
    if (n.parent === null) ancestry.length = 0;
    else {
      const parent = ancestry.indexOf(n.parent);
      if (parent === -1) return false;
      ancestry.length = parent + 1;
    }
    if ((n.op === "query" || n.op === "get") && ancestry.some((k) => ["query", "get"].includes(nodes[k].op)))
      return false;
    ancestry.push(i);
    return ancestry.length <= 16;
  });
}
export function validInitialization(v, correlation, context) {
  if (
    !fit(v, 2097152) ||
    !shape(v, ["kind", "abi", "correlation", "mode", "theme", "snapshot"]) ||
    v.kind !== "init" ||
    v.abi !== 1 ||
    !id(correlation) ||
    v.correlation !== correlation ||
    !["light", "dark"].includes(v.theme) ||
    !(context === "member" ? ["sample", "live"] : ["copy", "submit"]).includes(v.mode)
  )
    return false;
  const s = v.snapshot;
  if (
    !shape(s, ["scope", "collections", "view", "pages"]) ||
    !scope(s.scope) ||
    !tree(s.view) ||
    !bounded(s.collections, 16) ||
    !s.collections.every(collection) ||
    new Set(s.collections.map((c) => c.alias)).size !== s.collections.length ||
    !plain(s.pages) ||
    !Object.entries(s.pages).every(
      ([alias, p]) =>
        name(alias) &&
        page(
          s.collections.find((c) => c.alias === alias),
          p,
        ),
    )
  )
    return false;
  if (v.mode === "submit")
    return (
      Object.keys(s.pages).length === 0 &&
      s.collections.length === 1 &&
      s.collections[0].operations.length === 1 &&
      s.collections[0].operations[0] === "create"
    );
  if (v.mode === "copy")
    return s.collections.every((c) => c.operations.every((op) => ["query", "get", "count"].includes(op)));
  return true;
}

const readableDate = new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" });
const messages = {
  conflict: "Someone saved changes first.",
  quota: "This change exceeds the app limit.",
  denied: "This app is unavailable.",
  expired: "This app is unavailable.",
  changed: "A new version is available.",
  invalid: "Check your entries.",
  cancelled: "Cancelled.",
  unavailable: "This app is unavailable.",
};
function textElement(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function announce(text, alert = false) {
  const panel = document.getElementById("status");
  panel.setAttribute("role", alert ? "alert" : "status");
  panel.textContent = text;
  return panel;
}
function focusNotice(message) {
  const panel = announce(message, true);
  panel.tabIndex = -1;
  panel.focus();
  return panel;
}
function renderMiniApp({ snapshot, mode, theme }, request) {
  const main = document.querySelector("main");
  document.documentElement.classList.toggle("dark", theme === "dark");
  const { view, collections, pages } = snapshot;
  const children = view.map(() => []);
  const roots = [];
  for (const [index, node] of view.entries())
    (node.parent === null ? roots : children[node.parent]).push(index);
  const states = new Map(
    collections.map((c) => {
      const current = pages[c.alias] ?? { kind: "page", rows: [] };
      const month = view.find(
        (n) => n.op === "month" && c.fields.some((f) => f.id === n.field && f.type === "date"),
      );
      const initial =
        mode === "sample" && month ? current.rows[0]?.values[month.field]?.slice(0, 7) : undefined;
      return [
        c.alias,
        {
          c,
          current,
          original: current,
          selected: null,
          filter: initial ? { field: month.field, op: "month", value: initial } : null,
          drafts: new Map(),
          version: 0,
          dirty: false,
          busy: false,
        },
      ];
    }),
  );
  const live = mode === "live";
  function filtered(s) {
    if (live || !s.filter) return s.current;
    const { field, op, value } = s.filter;
    const rows = s.original.rows.filter((r) =>
      op === "month" ? r.values[field]?.startsWith(value) : r.values[field] === value,
    );
    return { kind: "page", rows, count: rows.length };
  }
  async function refresh(s, cursor) {
    if (!live) {
      draw();
      return;
    }
    if (!s.c.operations.includes("query")) return;
    const revision = ++s.version;
    const query = {};
    if (s.filter) query.where = [s.filter];
    if (cursor) query.cursor = cursor;
    if (s.c.operations.includes("count")) query.count = true;
    const next = await request({ op: "ocw.db.query", alias: s.c.alias, query });
    if (!next || revision !== s.version) return;
    if (next.kind !== "page") {
      focusNotice(messages[next.code]);
      return;
    }
    s.current = next;
    if (s.selected) s.selected = next.rows.find((r) => r.id === s.selected.id) ?? null;
    draw();
  }
  function controlsFor(s, r) {
    const key = r?.id ?? "new";
    return {
      key,
      fields: new Map(),
      get draft() {
        return s?.drafts.get(key);
      },
      remember(f, input) {
        const draft = s.drafts.get(key) ?? { version: r?.version, values: new Map() };
        draft.values.set(f.id, f.type === "boolean" ? input.checked : input.value);
        s.drafts.set(key, draft);
      },
    };
  }
  function inputFor(el, n, f, scope, r) {
    if (n.tag === "input") el.type = n.type;
    el.required = f.required;
    el.autocomplete = "off";
    if (f.type === "text") el.maxLength = f.maxLength;
    if (f.type === "number") {
      el.min = String(f.min);
      el.max = String(f.max);
      el.step = String(10 ** -f.precision);
    }
    if (f.type === "choice") {
      el.append(new Option("Choose an option", ""));
      for (const choice of f.choices) el.append(new Option(choice, choice));
    }
    const existing = scope.draft?.values.get(f.id) ?? r?.values[f.id];
    if (f.type === "boolean") el.checked = existing === true;
    else if (existing !== undefined) el.value = String(existing);
    scope.fields.set(f.id, { f, el });
    el.addEventListener("input", () => scope.remember(f, el));
  }
  function actionValues(scope, r) {
    const values = Object.create(null),
      unset = [],
      errors = [];
    for (const [key, { f, el }] of scope.fields) {
      if (r && !scope.draft?.values.has(key)) continue;
      if (f.type !== "boolean" && el.value === "" && !f.required && !el.validity.badInput) {
        if (r && Object.hasOwn(r.values, key)) unset.push(key);
        continue;
      }
      const v = f.type === "number" ? el.valueAsNumber : f.type === "boolean" ? el.checked : el.value;
      if (!value(f, v) || el.validity.badInput) {
        el.setAttribute("aria-invalid", "true");
        errors.push({ label: f.label, el });
      } else {
        el.removeAttribute("aria-invalid");
        values[key] = v;
      }
    }
    if (errors.length) {
      const panel = focusNotice("Check your entries.");
      for (const item of errors) {
        const link = textElement("button", `Check ${item.label}`);
        link.onclick = () => item.el.focus();
        panel.append(" ", link);
      }
      return null;
    }
    return { values, unset };
  }
  async function act(n, s, r, scope, button) {
    if (s.busy) return;
    if (n.op === "select") {
      s.selected = r;
      draw();
      main.querySelector(".selected")?.focus();
      return;
    }
    if (n.op === "next") return refresh(s, s.current.cursor);
    const changes = n.op === "delete" ? {} : actionValues(scope, r);
    if (!changes) return;
    if (mode === "sample") {
      announce("This example does not send answers.");
      return;
    }
    if (n.op === "update" && !Object.keys(changes.values).length && !changes.unset.length) {
      announce("No changes to save.");
      return;
    }
    const call = { op: `ocw.db.${n.op}`, alias: s.c.alias };
    if (r) {
      call.id = r.id;
      call.version = scope.draft?.version ?? r.version;
    }
    if (n.op !== "delete") call.values = changes.values;
    if (n.op === "update") call.unset = changes.unset;
    s.busy = true;
    button.disabled = true;
    try {
      const result = await request(call);
      if (!result) return;
      if (result.kind === "error") {
        const note = focusNotice(messages[result.code]);
        if (result.code === "conflict") {
          const next = textElement("button", "Review latest");
          next.onclick = () => {
            s.drafts.delete(scope.key);
            announce("Showing latest values.");
            void refresh(s);
          };
          note.append(" ", next);
        }
        return;
      }
      s.drafts.delete(scope.key);
      if (mode === "submit") {
        main.replaceChildren();
        announce("Submitted");
        return;
      }
      announce("Saved");
      await refresh(s);
    } finally {
      s.busy = false;
      button.disabled = false;
    }
  }
  function paint(parent, i, state, r, controls) {
    const n = view[i],
      op = n.op;
    if (n.tag === "#text") {
      parent.append(document.createTextNode(n.text));
      return;
    }
    const s = n.alias ? states.get(n.alias) : state;
    if (n.alias && !s) {
      parent.append(textElement("p", "This source is unavailable."));
      return;
    }
    const c = s?.c;
    const f = n.field ? c?.fields.find((def) => def.id === n.field) : null;
    if (n.field && !f) return;
    const editable =
      mode !== "copy" &&
      (r ? r.editable && c?.operations.includes("update") : c?.operations.includes("create"));
    const permittedInput = (def) =>
      editable && c?.fields.some((field) => field.id === def.field && field.writable);
    if (
      n.tag === "label" &&
      children[i].some((j) => {
        const control = view[j];
        return (
          (control.op === "input" && !permittedInput(control)) ||
          (["date", "month"].includes(control.op) && !c?.fields.some((field) => field.id === control.field))
        );
      })
    )
      return;
    if (
      (op === "input" && !permittedInput(n)) ||
      (op === "update" && (!r || !editable)) ||
      (op === "create" && !editable) ||
      (op === "delete" && (!r?.editable || !c?.operations.includes("delete") || mode === "copy")) ||
      (op === "get" && (!s?.selected || !c?.operations.includes("get"))) ||
      (op === "select" && (!r || !c?.operations.includes("get"))) ||
      (op === "count" && !c?.operations.includes("count")) ||
      (op === "next" && (!live || !s?.current.cursor)) ||
      (["query", "month", "date"].includes(op) && !c?.operations.includes("query"))
    )
      return;
    const cell = f ? r?.values[f.id] : undefined;
    if ((op === "when" && cell !== true) || (op === "missing" && cell !== undefined && cell !== "")) return;
    const el = document.createElement(n.tag);
    if (n.tag === "table") {
      const wrap = document.createElement("div");
      wrap.setAttribute("role", "region");
      wrap.setAttribute("aria-label", c?.label ?? "Table");
      wrap.tabIndex = 0;
      parent.append(wrap);
      wrap.append(el);
    } else parent.append(el);
    if (op === "missing") el.className = "missing";
    const scope = n.alias ? controlsFor(s, null) : controls;
    const renderChildren = (item, binding) => {
      for (const child of children[i]) paint(el, child, s, item, binding);
    };
    if (op === "query") {
      const data = filtered(s);
      if (data.rows.length === 0) {
        const blank = textElement(
          n.tag === "ul" || n.tag === "ol" ? "li" : n.tag === "tbody" ? "tr" : "p",
          "",
        );
        const container = n.tag === "tbody" ? document.createElement("td") : blank;
        if (container !== blank) blank.append(container);
        container.textContent = s.filter?.op === "month" ? "No visits this month." : "No entries yet.";
        if (s.filter?.op === "month") {
          const change = textElement("button", "Choose another month");
          change.onclick = () => s.month?.focus();
          container.append(" ", change);
        }
        el.append(blank);
      }
      for (const item of data.rows) {
        const group = controlsFor(s, item);
        renderChildren(item, group);
        const target = el.lastElementChild;
        const hint =
          c.mode === "personal"
            ? "Only you"
            : item.own && item.editable && c.mode === "edit_own"
              ? "Your entry"
              : null;
        if (hint && target && target.tagName === "LI") target.prepend(textElement("small", hint));
      }
    } else if (op === "get") {
      el.className = "selected";
      el.tabIndex = -1;
      renderChildren(s.selected, controlsFor(s, s.selected));
    } else if (op === "input") {
      inputFor(el, n, f, scope, r);
    } else if (op === "month" || op === "date") {
      el.type = op;
      el.value = s.filter?.field === f.id ? s.filter.value : "";
      if (op === "month") s.month = el;
      el.onchange = () => {
        s.filter = el.value ? { field: f.id, op: op === "month" ? "month" : "eq", value: el.value } : null;
        s.selected = null;
        void refresh(s);
      };
    } else if (op === "value") {
      if (cell === undefined) return;
      if (f.type === "date") {
        const time = textElement("time", readableDate.format(new Date(cell)));
        time.dateTime = cell;
        el.append(time);
      } else el.textContent = typeof cell === "boolean" ? (cell ? "Yes" : "No") : String(cell);
    } else if (op === "count") {
      const data = filtered(s);
      if (data.count !== undefined) el.textContent = String(data.count);
    } else {
      renderChildren(r, scope);
      if (n.tag === "button") {
        el.type = "button";
        el.onclick = () => void act(n, s, r, scope, el);
      }
    }
  }
  function draw() {
    const fragment = document.createDocumentFragment();
    for (const i of roots) paint(fragment, i, null, null, null);
    main.replaceChildren(fragment);
  }
  draw();
  if (live) {
    const watch = async () => {
      for (const s of states.values()) {
        if (s.c.operations.includes("subscribe")) {
          const result = await request({ op: "ocw.db.subscribe", alias: s.c.alias });
          if (result?.kind !== "subscription" || !result.active) break;
        }
      }
    };
    void watch();
  }
  return async (aliases) => {
    for (const alias of aliases) {
      const state = states.get(alias);
      if (!state || state.dirty) continue;
      state.dirty = true;
      try {
        await refresh(state);
      } finally {
        state.dirty = false;
      }
    }
  };
}

// A fragment chooses a name, never a caller-supplied destination. The desktop
// authority is fixed in both the server document and this hash-pinned asset.
export function viewerDestination(fragment, parents) {
  const match = /^#(member|public|desktop)\.([\da-f-]+)$/.exec(fragment);
  if (!match || !id(match[2])) return null;
  const [, name, correlation] = match;
  const target = parents[name];
  if (name === "desktop") {
    if (target !== "ocw-app://workspace" || correlation[14] !== "4") return null;
    return { context: "member", target, correlation };
  }
  if (!target || target.includes("*") || !/^https?:\/\//.test(target)) return null;
  try {
    if (new URL(target).origin !== target) return null;
  } catch {
    return null;
  }
  return { context: name, target, correlation };
}

function start() {
  const status = "This app is unavailable.";
  if (!location.hash) {
    announce("Viewer ready");
    return;
  }
  const destination = viewerDestination(location.hash, document.body.dataset);
  if (!destination || window.parent === window) {
    announce(status);
    return;
  }
  const { context, target, correlation } = destination;
  const channel = new MessageChannel(),
    port = channel.port1;
  let active = true,
    initialized,
    update,
    seq = 0;
  const pending = new Map();
  const deadline = setTimeout(close, 5000);
  function header(kind) {
    return { kind, correlation, abi: 1, scope: initialized.snapshot.scope };
  }
  function close() {
    if (!active) return;
    active = false;
    clearTimeout(deadline);
    if (initialized) port.postMessage(header("close"));
    initialized = null;
    update = null;
    for (const call of pending.values()) call.resolve(null);
    pending.clear();
    port.onmessage = null;
    port.close();
    document.querySelector("main").replaceChildren();
    announce(status);
  }
  function request(call) {
    if (!active) return Promise.resolve(null);
    if (pending.size >= 4) return Promise.resolve({ kind: "error", code: "quota" });
    if (
      !initialized ||
      !(initialized.mode === "live" || (initialized.mode === "submit" && call.op === "ocw.db.create"))
    ) {
      close();
      return Promise.resolve(null);
    }
    const c = initialized.snapshot.collections.find((entry) => entry.alias === call.alias);
    const verb = call.op === "ocw.db.unsubscribe" ? "subscribe" : call.op.slice(7);
    const message = { ...header("request"), seq: seq + 1, call };
    if (!c?.operations.includes(verb) || !fit(message, 65536))
      return Promise.resolve({ kind: "error", code: "invalid" });
    return new Promise((resolve) => {
      pending.set(++seq, { resolve, c, verb });
      port.postMessage(message);
    });
  }
  function receive(event) {
    if (!active) return;
    const v = event.data;
    if (event.ports.length > 0) {
      for (const transfer of event.ports) transfer.close();
      return close();
    }
    if (!initialized) {
      if (!validInitialization(v, correlation, context)) return close();
      clearTimeout(deadline);
      initialized = v;
      announce(v.mode === "sample" ? "Viewer ready" : "");
      update = renderMiniApp(v, request);
      return;
    }
    const expected = initialized.snapshot.scope;
    if (
      !fit(v, 262144) ||
      !plain(v) ||
      v.abi !== 1 ||
      v.correlation !== correlation ||
      !scope(v.scope) ||
      v.scope.appId !== expected.appId ||
      v.scope.digest !== expected.digest ||
      v.scope.releaseId !== expected.releaseId ||
      v.scope.generation !== expected.generation
    )
      return close();
    if (v.kind === "invalidate") {
      if (
        initialized.mode !== "live" ||
        !shape(v, ["kind", "abi", "correlation", "scope", "aliases"]) ||
        !bounded(v.aliases, 8) ||
        !v.aliases.every((alias) =>
          initialized.snapshot.collections.some(
            (c) => c.alias === alias && c.operations.includes("subscribe"),
          ),
        )
      )
        return close();
      void update(v.aliases);
      return;
    }
    if (
      v.kind !== "reply" ||
      !shape(v, ["kind", "abi", "correlation", "scope", "seq", "result"]) ||
      !pending.has(v.seq) ||
      !plain(v.result)
    )
      return close();
    const r = v.result,
      entry = pending.get(v.seq);
    const valid =
      r.kind === "error"
        ? shape(r, ["kind", "code"]) && Object.hasOwn(messages, r.code)
        : entry.verb === "query" || entry.verb === "get"
          ? page(entry.c, r)
          : entry.verb === "subscribe"
            ? shape(r, ["kind", "active"]) && r.kind === "subscription" && typeof r.active === "boolean"
            : initialized.mode === "submit"
              ? shape(r, ["submitted"]) && r.submitted === true
              : shape(r, ["kind", "id", "version"]) && r.kind === "saved" && id(r.id) && positive(r.version);
    if (!valid) return close();
    pending.delete(v.seq);
    entry.resolve(r);
  }
  port.onmessage = (event) => {
    try {
      receive(event);
    } catch {
      close();
    }
  };
  port.onmessageerror = close;
  window.addEventListener("pagehide", close, { once: true });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  window.parent.postMessage({ kind: "hello", abi: 1, correlation }, target, [channel.port2]);
}
if (typeof document !== "undefined") start();
