// ADR-0169. `ocw`, what an app can do. Every call goes to the host page through one port; the API decides each as the
// person who has the app open. Nothing here is a security boundary: lock.js, the response headers and the API are.
(() => {
  const waiting = new Map();
  const watches = new Map();
  const versions = new Map();
  const names = new Map();
  let port;
  let next = 1;
  let start;
  const started = new Promise((resolve) => {
    start = resolve;
  });

  class AppError extends Error {
    constructor({ code, message, problems }) {
      super(problems?.length ? problems.join(". ") : message);
      this.name = "AppError";
      this.code = code;
      this.problems = problems ?? [];
    }
  }

  async function call(op, args) {
    await started;
    const id = next++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      port.postMessage({ id, op, args });
    });
  }

  const flat = (row) => {
    versions.set(row.id, row.version);
    return {
      ...row.values,
      id: row.id,
      version: row.version,
      author: row.author,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
      can_change: row.canChange,
      work: row.work ?? null,
    };
  };
  const learn = (people) => {
    for (const p of people ?? []) names.set(p.id, p.name);
  };
  // `{ status: "open" }` is short for a list of filters.
  const filters = (where) => {
    if (!where) return [];
    if (Array.isArray(where)) return where;
    return Object.entries(where).map(([field, value]) =>
      value === null
        ? { field, op: "empty" }
        : Array.isArray(value)
          ? { field, op: "in", value }
          : { field, op: "eq", value },
    );
  };
  const sorting = (sort) =>
    (sort ? (Array.isArray(sort) ? sort : [sort]) : []).map((s) =>
      typeof s === "string" ? { field: s.replace(/^-/, ""), dir: s.startsWith("-") ? "desc" : "asc" } : s,
    );
  const query = (collection, { where, sort, search, limit, offset } = {}) => ({
    collection,
    where: filters(where),
    sort: sorting(sort),
    ...(search ? { search: String(search) } : {}),
    ...(limit ? { limit } : {}),
    ...(offset ? { offset } : {}),
  });
  const idOf = (row) => (typeof row === "string" ? row : row.id);
  const versionOf = (row) => (typeof row === "string" ? versions.get(row) : row.version) ?? 0;

  const db = {
    async list(collection, options) {
      const page = await call("list", query(collection, options));
      learn(page.people);
      const rows = page.rows.map(flat);
      rows.total = page.total;
      return rows;
    },
    async get(collection, id) {
      const page = await call("get", { collection, id });
      learn(page.people);
      return page.rows[0] ? flat(page.rows[0]) : null;
    },
    add: async (collection, values) =>
      flat((await call("add", { collection, id: crypto.randomUUID?.(), values })).row),
    update: async (_collection, row, values) =>
      flat((await call("update", { id: idOf(row), version: versionOf(row), values })).row),
    remove: async (_collection, row) => {
      await call("remove", { id: idOf(row), version: versionOf(row) });
    },
    async summary(collection, { where, search, by, sum } = {}) {
      const { groups } = await call("summary", {
        collection,
        where: filters(where),
        ...(search ? { search } : {}),
        ...(by ? { by } : {}),
        ...(sum ? { sum } : {}),
      });
      return groups;
    },
    count: async (collection, where) => (await db.list(collection, { where, limit: 1 })).total,
    /** Calls `show` with the rows now and again after every change. Returns a function that stops it. */
    watch(collection, options, show) {
      const id = next++;
      const run = typeof options === "function" ? options : show;
      const wanted = typeof options === "function" ? {} : options;
      let turn = 0;
      const refresh = async () => {
        const mine = ++turn;
        try {
          const rows = await db.list(collection, wanted);
          if (mine === turn && watches.has(id)) await run(rows);
        } catch (error) {
          report(error);
        }
      };
      watches.set(id, { collection, refresh });
      refresh();
      return () => watches.delete(id);
    },
  };

  const problem = (message, line) => {
    if (port)
      port.postMessage({ id: 0, op: "problem", args: { message: String(message).slice(0, 500), line } });
  };
  function report(error, line) {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    problem(text, line);
    if (error instanceof AppError) toast(error.message, "error");
  }

  function toast(text, kind = "ok") {
    let tray = document.querySelector(".ocw-toasts");
    if (!tray) {
      tray = document.createElement("div");
      tray.className = "ocw-toasts";
      tray.setAttribute("role", "status");
      document.body.append(tray);
    }
    const note = document.createElement("div");
    note.className = `ocw-toast ${kind}`;
    note.textContent = String(text);
    // The last one says it all; several of the same would pile up.
    tray.replaceChildren(note);
    setTimeout(() => note.remove(), 4000);
  }

  function confirm(text, { yes = "OK", no = "Cancel", danger = false } = {}) {
    return new Promise((resolve) => {
      const box = document.createElement("dialog");
      box.className = "ocw-confirm";
      const line = document.createElement("p");
      line.textContent = String(text);
      const actions = document.createElement("div");
      actions.className = "row end";
      const button = (label, value, style) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = style;
        b.textContent = label;
        b.addEventListener("click", () => box.close(value));
        actions.append(b);
        return b;
      };
      button(no, "", "btn");
      const accept = button(yes, "yes", danger ? "btn danger" : "btn primary");
      box.append(line, actions);
      box.addEventListener("close", () => {
        box.remove();
        resolve(box.returnValue === "yes");
      });
      document.body.append(box);
      box.showModal();
      accept.focus();
    });
  }

  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  class Markup {
    constructor(text) {
      this.text = text;
    }
    toString() {
      return this.text;
    }
  }
  const piece = (value) => {
    if (Array.isArray(value)) return value.map(piece).join("");
    if (value instanceof Markup) return value.text;
    if (value === null || value === undefined || value === false) return "";
    return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);
  };
  /** ocw.html`<b>${text}</b>`: values show as text, other ocw.html pieces and lists of them as markup. */
  const html = (strings, ...values) =>
    new Markup(strings.map((s, i) => s + (i < values.length ? piece(values[i]) : "")).join(""));

  const ocw = {
    me: null,
    role: "view",
    can_edit: false,
    db,
    html,
    /** The name of a person whose id came with a row. */
    name: (id) => names.get(id) ?? "",
    people: async () => {
      const { people } = await call("people", {});
      learn(people);
      return people;
    },
    toast,
    confirm,
    /** Tandem shows the address and asks before it opens. */
    open: (url) => call("open", { url: String(url) }),
    download: (name, text, type = "text/csv") =>
      call("download", { name: String(name), text: String(text), type }),
    Error: AppError,
  };

  // A sandboxed page never submits a form, so its submit event never fires either. Give it back.
  const submit = (form, submitter) => {
    if (!form.noValidate && !submitter?.formNoValidate && !form.reportValidity()) return;
    form.dispatchEvent(
      new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: submitter ?? null }),
    );
  };
  HTMLFormElement.prototype.requestSubmit = function (submitter) {
    submit(this, submitter);
  };
  addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest("button, input[type=submit], input[type=image]");
    if (button?.form && !button.disabled && (button.type === "submit" || button.type === "image")) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      submit(button.form, button);
      return;
    }
    const link = target?.closest("a[href]");
    if (link && !event.defaultPrevented && /^https?:/i.test(link.href)) {
      event.preventDefault();
      ocw.open(link.href).catch(report);
    }
  });
  addEventListener("keydown", (event) => {
    const field = event.target;
    if (event.key !== "Enter" || event.defaultPrevented || event.isComposing) return;
    if (!(field instanceof HTMLInputElement) || !field.form) return;
    if (field.form.querySelector("button:not([type=button]):not([type=reset]), input[type=submit]")) return;
    event.preventDefault();
    submit(field.form);
  });
  for (const [name, use] of [
    ["alert", "ocw.toast(text)"],
    ["confirm", "await ocw.confirm(text)"],
    ["prompt", "a form"],
  ])
    globalThis[name] = () => {
      throw new Error(`${name}() is not available in a mini app. Use ${use}.`);
    };

  addEventListener("error", (event) => {
    const line = event.lineno - Number(document.documentElement.dataset.line ?? 0);
    report(event.error ?? event.message, line > 0 ? line : undefined);
  });
  addEventListener("unhandledrejection", (event) => {
    const skip = Number(document.documentElement.dataset.line ?? 0);
    const line = [...String(event.reason?.stack ?? "").matchAll(/:(\d+):\d+\)?$/gm)]
      .map((m) => Number(m[1]) - skip)
      .find((n) => n > 0);
    report(event.reason, line);
  });

  // The person's light or dark, and their accent colour.
  const theme = ({ theme: value, accent, onAccent }) => {
    const root = document.documentElement;
    root.dataset.theme = value === "dark" ? "dark" : "light";
    if (accent) root.style.setProperty("--accent", accent);
    if (onAccent) root.style.setProperty("--on-accent", onAccent);
  };
  let waitingToRefresh = false;
  const touched = new Set();
  const heard = ({ data }) => {
    if (data.changed) {
      // Several quick changes refresh once.
      for (const collection of data.changed) touched.add(collection);
      if (waitingToRefresh) return;
      waitingToRefresh = true;
      setTimeout(() => {
        waitingToRefresh = false;
        const now = new Set(touched);
        touched.clear();
        for (const w of watches.values()) if (now.has("*") || now.has(w.collection)) w.refresh();
      }, 80);
      return;
    }
    if (data.theme) return theme(data);
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) call?.reject(new AppError(data.error));
    else call?.resolve(data.value);
  };
  const hello = (event) => {
    if (event.source !== parent || event.data?.ocw !== "start" || !event.ports[0]) return;
    removeEventListener("message", hello);
    port = event.ports[0];
    port.onmessage = heard;
    ocw.me = event.data.me;
    ocw.role = event.data.role;
    ocw.can_edit = event.data.role === "owner" || event.data.role === "edit";
    if (event.data.lang) document.documentElement.lang = event.data.lang;
    learn([event.data.me]);
    theme(event.data);
    Object.freeze(ocw);
    port.postMessage({ id: 0, op: "ready" });
    start();
  };
  addEventListener("message", hello);
  globalThis.ocw = ocw;
  globalThis.__ocwStarted = started;
})();
