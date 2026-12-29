// ADR-0173. `ocw`, what an app can do. Every call goes to the host page through one port; the API decides each as the
// person who has the app open. Nothing here is a security boundary: lock.js, the response headers and the API are.
(() => {
  const waiting = new Map();
  const watches = new Map();
  const versions = new Map();
  const names = new Map();
  const files = new Map();
  // The fields that hold photos and files, by collection.
  let fileFields = {};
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

  async function call(op, args, moved = []) {
    await started;
    const id = next++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      port.postMessage({ id, op, args }, moved);
    });
  }

  const flat = (collection, row) => {
    versions.set(row.id, row.version);
    const values = { ...row.values };
    for (const key of fileFields[collection] ?? [])
      values[key] = (values[key] ?? []).flatMap((id) => files.get(id) ?? []);
    return {
      ...values,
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
  const keep = (found) => {
    for (const f of found ?? []) files.set(f.id, f);
  };
  const LARGEST = 25 * 1024 * 1024;
  const uploads = new WeakMap();
  // The same file is sent once, also when saving its row failed and the person tries again.
  function upload(file) {
    let task = uploads.get(file);
    if (!task) {
      task = (async () => {
        if (file.size > LARGEST)
          throw new AppError({
            code: "file_too_large",
            message: `${file.name || "This file"}: up to 25 MB.`,
          });
        const data = await file.arrayBuffer();
        const stored = await call("upload", { name: file.name || "file", data }, [data]);
        keep([stored]);
        return stored.id;
      })();
      uploads.set(file, task);
      task.catch(() => uploads.delete(file));
    }
    return task;
  }
  // A field of files takes what a file input gives, files a row already has, or their ids.
  async function outgoing(collection, values) {
    const out = { ...values };
    for (const key of fileFields[collection] ?? []) {
      const given = out[key];
      if (given === undefined || given === null) continue;
      const ids = [];
      const list = given instanceof FileList || Array.isArray(given) ? [...given] : [given];
      for (const f of list) {
        if (f instanceof Blob) {
          // What an empty file input leaves in a form.
          if (f.size || f.name) ids.push(await upload(f));
        } else if (f) ids.push(idOf(f));
      }
      out[key] = ids;
    }
    return out;
  }
  const pictures = new Map();
  const queue = [];
  let loading = 0;
  const turn = async (run) => {
    if (loading >= 6) await new Promise((go) => queue.push(go));
    loading++;
    try {
      return await run();
    } finally {
      loading--;
      queue.shift()?.();
    }
  };
  /** The address of a small or a large picture of a file, for an <img>. */
  function picture(file, size = "thumb") {
    const id = idOf(file);
    const key = `${id} ${size}`;
    let task = pictures.get(key);
    if (!task) {
      task = turn(() => call("picture", { id, size })).then(
        ({ type, data }) => `data:${type};base64,${data}`,
      );
      pictures.set(key, task);
      task.catch(() => pictures.delete(key));
      if (pictures.size > 200) pictures.delete(pictures.keys().next().value);
    }
    return task;
  }
  const save = (file) => call("save", { id: idOf(file) });
  // <img data-file="id"> shows the file, wherever and whenever the app writes it.
  const fill = (img) => {
    const { file, size } = img.dataset;
    if (!file) return;
    picture(file, size === "large" ? "large" : "thumb").then(
      (src) => {
        if (img.dataset.file === file) img.src = src;
      },
      () => {},
    );
  };
  new MutationObserver((changes) => {
    for (const { type, target, addedNodes } of changes) {
      if (type === "attributes") {
        if (target.matches("img")) fill(target);
      } else
        for (const node of addedNodes)
          if (node instanceof Element) {
            if (node.matches("img[data-file]")) fill(node);
            for (const img of node.querySelectorAll("img[data-file]")) fill(img);
          }
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-file", "data-size"],
  });
  /** A picture large over the app, with its original to save. Any other file is saved. */
  async function view(file) {
    const f = files.get(idOf(file));
    if (!f?.image) return save(file);
    const box = document.createElement("dialog");
    box.className = "ocw-view";
    const img = document.createElement("img");
    img.alt = f.name;
    if (f.width && f.height) img.style.aspectRatio = `${f.width} / ${f.height}`;
    img.dataset.size = "large";
    img.dataset.file = f.id;
    const bar = document.createElement("div");
    bar.className = "row between";
    const name = document.createElement("span");
    name.className = "small muted";
    name.textContent = f.name;
    const actions = document.createElement("span");
    actions.className = "row";
    for (const [sign, label, run] of [
      ["⤓", "Download", () => save(f).catch(report)],
      ["✕", "Close", () => box.close()],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("aria-label", label);
      b.textContent = sign;
      b.addEventListener("click", run);
      actions.append(b);
    }
    bar.append(name, actions);
    box.append(bar, img);
    box.addEventListener("click", (event) => {
      if (event.target === box) box.close();
    });
    box.addEventListener("close", () => box.remove());
    document.body.append(box);
    box.showModal();
  }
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
      keep(page.files);
      const rows = page.rows.map((row) => flat(collection, row));
      rows.total = page.total;
      return rows;
    },
    async get(collection, id) {
      const page = await call("get", { collection, id });
      learn(page.people);
      keep(page.files);
      return page.rows[0] ? flat(collection, page.rows[0]) : null;
    },
    async add(collection, values) {
      const sent = await outgoing(collection, values);
      const done = await call("add", { collection, id: crypto.randomUUID?.(), values: sent });
      keep(done.files);
      return flat(collection, done.row);
    },
    async update(collection, row, values) {
      const sent = await outgoing(collection, values);
      const done = await call("update", { id: idOf(row), version: versionOf(row), values: sent });
      keep(done.files);
      return flat(collection, done.row);
    },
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
    /** A connected service the app declared. Tandem asks the person before the first call and before each change. */
    service: (key) => ({
      call: async (tool, args = {}) => {
        const said = await call("service", { key, tool, args });
        let data = null;
        try {
          data = JSON.parse(said.text);
        } catch {}
        return { data, ...said };
      },
    }),
    toast,
    confirm,
    picture,
    view,
    save,
    /** Tandem shows the address and asks before it opens. */
    open: (url) => call("open", { url: String(url) }),
    /** The Work Zone session of a row (`row.work.session`). */
    openWork: (row) => call("work", { id: row?.work?.session }),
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
    fileFields = Object.fromEntries(
      (event.data.collections ?? []).map((c) => [
        c.key,
        c.fields.filter((f) => f.type === "files").map((f) => f.key),
      ]),
    );
    theme(event.data);
    Object.freeze(ocw);
    port.postMessage({ id: 0, op: "ready" });
    start();
  };
  addEventListener("message", hello);
  globalThis.ocw = ocw;
  globalThis.__ocwStarted = started;
})();
