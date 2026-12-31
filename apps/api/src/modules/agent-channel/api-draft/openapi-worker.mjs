// One document per process, with the files it refers to when the parent fetched them. This process has no network: it
// names the files it lacks (`needs`). The parent passes the resolved YAML entry and a closed selection.
for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"])
  console[method] = () => undefined;
const [yaml, options] = process.argv.slice(2);
const {
  specUrl,
  include,
  exclude = [],
  headers = {},
  baseUrl,
  authHeader,
  filter,
  area,
  areas,
  after,
  maxBytes,
  answerBytes,
  indexRows,
  indexBytes,
  indexAreas,
  maxTools,
  files = [],
  have = [],
  taken = [],
  held = [],
} = JSON.parse(options);
const MAX_FIELDS = 64;
const MAX_DEPTH = 3;
class Refused extends Error {}
function refuse(code = "schema_unsupported") {
  throw new Refused(code);
}
async function parse(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimStart();
  return text.startsWith("{")
    ? JSON.parse(text)
    : (await import(yaml)).parse(text, {
        maxAliasCount: 50,
        uniqueKeys: true,
        schema: "core",
        merge: false,
        prettyErrors: false,
      });
}
/** The document, then each file in the order and with the size the parent says. */
async function documents() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxBytes) refuse("spec_too_large");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  let at = size - files.reduce((sum, file) => sum + file.size, 0);
  const data = await parse(bytes.subarray(0, at));
  const legacy = data?.swagger === "2.0";
  if (!legacy && !/^3\.[012]\.\d+$/u.test(data?.openapi)) refuse("unsupported_spec");
  const others = new Map();
  for (const file of files) {
    const part = bytes.subarray(at, at + file.size);
    at += file.size;
    try {
      others.set(file.url, adopt(await parse(part), file.url));
    } catch (error) {
      // A file that cannot be read is one that is not there: what needs it is left out by name.
      if (error instanceof Refused) throw error;
    }
  }
  return { doc: legacy ? modern(data) : data, others };
}
const VERBS = ["get", "post", "put", "patch", "delete"];
/** Swagger 2.0 says the address and the sign-ins in other words. Its operations are read by `legacyRequest`. */
function modern(data) {
  const { host, basePath = "", schemes, securityDefinitions = {} } = data;
  const url = `https://${host ?? new URL(specUrl).host}/${String(basePath).replace(/^\/+/u, "")}`;
  // A host that is more than a host has no address: an unknown variable says so.
  const valid = host === undefined || (typeof host === "string" && /^[a-z0-9.-]+(?::\d+)?$/iu.test(host));
  const secure = [{ url: valid ? url : "{host}" }];
  const securitySchemes = {};
  for (const [key, s] of Object.entries(securityDefinitions)) {
    const flow = { accessCode: "authorizationCode", application: "clientCredentials" }[s?.flow];
    if (s?.type === "basic") securitySchemes[key] = { type: "http", scheme: "basic" };
    else if (s?.type === "oauth2")
      securitySchemes[key] = { type: "oauth2", flows: flow ? { [flow]: s } : {} };
    else securitySchemes[key] = s;
  }
  const https = !Array.isArray(schemes) || schemes.length === 0 || schemes.includes("https");
  return { ...data, legacy: true, secure, servers: https ? secure : [], components: { securitySchemes } };
}
/** Swagger 2.0 keeps the body among the parameters. A list sent with commas is not one the executor can send. */
function legacyRequest(params, consumes, shared) {
  let body;
  const form = {};
  const isJson = (type) => /^application\/json(?:;|$)/iu.test(type);
  for (const [key, p] of params) {
    if (p.in === "body") body = p;
    if (p.in === "formData") form[p.name] = p;
    if (["body", "formData"].includes(p.in)) params.delete(key);
    else {
      const list = p.type === "array" && (p.collectionFormat ?? "csv");
      const sent = !list || list === (p.in === "query" ? "multi" : "csv");
      params.set(key, { name: p.name, in: p.in, required: p.required, schema: p, unsent: !sent });
    }
  }
  if (body) {
    const said = consumes ?? shared ?? [];
    const types = said.length > 0 ? said : ["application/json"];
    return { required: body.required, content: Object.fromEntries(types.map((t) => [t, body])) };
  }
  const fields = Object.values(form);
  if (!fields.length) return undefined;
  const schema = {
    type: "object",
    properties: form,
    required: fields.filter((p) => p.required).map((p) => p.name),
  };
  // Form fields travel as JSON only where the operation itself says it takes JSON.
  const types = consumes?.some(isJson) ? ["application/json"] : (consumes ?? ["form"]);
  return { required: true, content: Object.fromEntries(types.map((t) => [t, { schema }])) };
}
const clean = (v, n) =>
  typeof v === "string"
    ? v
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, n)
    : "";
/** What another file says about the address never counts: only the document itself does. */
const foreign = new WeakSet();
/** Nor what it says about the sign-in: it can only leave its own action out. */
const foreignSignIn = new WeakSet();
/** Names inside another file are relative to that file: they are made whole once, when it is read. */
function adopt(data, url) {
  const queue = [data];
  const seen = new Set(queue);
  for (const item of queue) {
    if (!item || typeof item !== "object") continue;
    if (Object.hasOwn(item, "servers")) foreign.add(item);
    if (Object.hasOwn(item, "security")) foreignSignIn.add(item);
    if (typeof item.$ref === "string" && URL.canParse(item.$ref, url))
      item.$ref = new URL(item.$ref, url).href;
    for (const child of Object.values(item)) {
      if (!child || typeof child !== "object" || seen.has(child)) continue;
      if (seen.size > 1000000) refuse("spec_too_large");
      seen.add(child);
      queue.push(child);
    }
  }
  return data;
}
/** The files the chosen actions need and this process does not have. */
const missing = new Set();
let nodes = 0;
function resolver(doc, others) {
  const root = new URL(specUrl).href;
  const target = (ref) => {
    const cut = typeof ref === "string" ? ref.indexOf("#") : 0;
    if (ref?.startsWith?.("#/")) return { file: doc, name: root, pointer: ref.slice(1) };
    if (typeof ref !== "string" || cut === 0 || !URL.canParse(ref, root)) refuse("external_ref");
    const url = new URL(ref, root);
    const pointer = url.hash.slice(1);
    url.hash = "";
    if (pointer && !pointer.startsWith("/")) refuse("external_ref");
    if (url.href === root) return { file: doc, name: root, pointer };
    if (!others.has(url.href)) {
      // The parent decides which addresses may be called.
      if (/^https?:$/u.test(url.protocol) && url.href.length <= 512) missing.add(url.href);
      refuse("external_ref");
    }
    return { file: others.get(url.href), name: url.href, pointer };
  };
  return function resolve(input) {
    let item = input;
    const seen = new Set();
    while (item && typeof item === "object") {
      if (++nodes > 200000) refuse("spec_invalid");
      if (!Object.hasOwn(item, "$ref")) return item;
      const { file, name, pointer } = target(item.$ref);
      const id = `${name}#${pointer}`;
      if (seen.has(id) || seen.size >= 16) refuse("ref_cycle");
      seen.add(id);
      item = file;
      for (const raw of pointer.split("/").slice(1)) {
        let key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
        if (item && !Object.hasOwn(item, key)) key = decoded(key);
        if (!item || !Object.hasOwn(item, key)) refuse();
        item = item[key];
      }
    }
    refuse();
  };
}
/** "%7Bid%7D" in a pointer is "{id}" in the file. */
function decoded(key) {
  try {
    return decodeURIComponent(key).replaceAll("~1", "/").replaceAll("~0", "~");
  } catch {
    return key;
  }
}
/** Adds to `missing` every file a request of this action leads to, so they are asked for together. */
function need(input, resolve) {
  const queue = [input];
  const seen = new Set();
  for (const item of queue) {
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    if (seen.size > 5000) return;
    seen.add(item);
    if (typeof item.$ref === "string") {
      try {
        queue.push(resolve(item));
      } catch (error) {
        if (error.message === "spec_invalid") throw error;
      }
      continue;
    }
    // What the service answers is not part of a request.
    for (const [key, child] of Object.entries(item))
      if (!["responses", "example", "examples", "callbacks"].includes(key)) queue.push(child);
  }
}
function server(doc) {
  const target = doc.servers?.[0];
  if (!target) refuse("address_unknown");
  const raw = (target.url ?? "/").replace(/\{([^{}]+)\}/gu, (_, k) => {
    const value = target.variables?.[k]?.default;
    if (typeof value !== "string") refuse("spec_invalid");
    return value;
  });
  if (/[{}]/u.test(raw)) refuse("spec_invalid");
  const url = new URL(raw, specUrl);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    refuse("spec_invalid");
  return url.href.replace(/\/$/u, "");
}
const legacyServers = (doc, op) =>
  Array.isArray(op.schemes) ? (op.schemes.includes("https") ? doc.secure : []) : doc.servers;
function operations(doc, resolve) {
  const found = new Map();
  // Every operation the document has, also those that are not read: a part is never counted as the whole.
  found.count = 0;
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    if (path.startsWith("x-")) continue;
    const readable = /^\/[^\s\p{Cc}]*$/u.test(path) && path.length <= 512;
    let methods;
    try {
      methods = resolve(item);
    } catch (error) {
      if (error.message === "spec_invalid") throw error;
      // Its operations are elsewhere: at least one, named by its path.
      found.count++;
      const key = `ANY ${path}`;
      if (readable && found.size < 2000)
        found.set(key, {
          op: {},
          broken: error.message,
          raw: item,
          method: "ANY",
          key,
          path,
          summary: "",
          parameters: [],
        });
      continue;
    }
    // OpenAPI 3.2 names methods this workspace does not send: they count, and are left out by name.
    const more = Object.entries(methods.additionalOperations ?? {});
    const listed = [...VERBS, "query"].map((verb) => [verb.toUpperCase(), methods[verb]]);
    for (const [method, raw] of [...listed, ...more]) {
      if (!raw) continue;
      found.count++;
      if (!readable || found.size === 2000 || !/^[A-Z]{1,20}$/u.test(method)) continue;
      const key = `${method} ${path}`;
      let op = raw;
      let broken = VERBS.includes(method.toLowerCase()) ? null : "schema_unsupported";
      try {
        op = resolve(raw);
      } catch (error) {
        if (error.message === "spec_invalid") throw error;
        broken = error.message;
      }
      const said = op.servers ? op : methods.servers ? methods : null;
      if (said && foreign.has(said)) broken ??= "other_address";
      const summary = clean(op.summary || op.description, 200);
      found.set(key, {
        op,
        broken,
        raw,
        servers: doc.legacy ? legacyServers(doc, op) : (said ?? doc).servers,
        legacy: doc.legacy ? { shared: doc.consumes } : null,
        method,
        key,
        path,
        summary,
        parameters: methods.parameters ?? [],
      });
    }
  }
  return found;
}
/** The document's own groups: its tags, or the first part of the path that tells one action from another. */
function areasOf(found) {
  const paths = [...found.values()].map((row) => row.path.split("/").slice(1));
  let common = 0;
  while (paths.length && paths.every((p) => p.length > common + 1 && p[common] === paths[0][common]))
    common++;
  return ({ op, path }) => {
    const tags = (Array.isArray(op.tags) ? op.tags : []).map((tag) => clean(tag, 80)).filter(Boolean);
    if (tags.length) return [...new Set(tags)];
    const parts = path.split("/").slice(1 + common);
    return [clean(parts.find((part) => part && !part.startsWith("{")) ?? "/", 80)];
  };
}
function index(found) {
  const rows = [];
  const groupsOf = areasOf(found);
  const groups = new Map();
  const needle = filter?.toLowerCase() ?? "";
  for (const row of found.values()) {
    const { key, method, summary, op } = row;
    const inside = groupsOf(row);
    if (area !== undefined && !inside.includes(area)) continue;
    if (
      needle &&
      ![key, summary, op.operationId, ...(Array.isArray(op.tags) ? op.tags : [])].some(
        (s) => typeof s === "string" && s.toLowerCase().includes(needle),
      )
    )
      continue;
    for (const name of inside) groups.set(name, (groups.get(name) ?? 0) + 1);
    rows.push({ key, summary, readOnlyCandidate: method === "GET" });
  }
  rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const output = {
    status: "index",
    operations: [],
    total: needle || area !== undefined ? rows.length : found.count,
    truncated: false,
  };
  const size = (value) => Buffer.byteLength(JSON.stringify(value));
  const fill = () => {
    let bytes = size(output);
    output.operations = [];
    output.truncated = false;
    for (const row of rows) {
      if (after !== undefined && row.key <= after) continue;
      bytes += size(row) + 1;
      if (bytes > indexBytes || output.operations.length === indexRows) {
        output.truncated = true;
        break;
      }
      output.operations.push(row);
    }
  };
  fill();
  // Too many to read at once: at the start, the groups say where to look.
  if (output.truncated && !needle && area === undefined && after === undefined && groups.size > 1) {
    output.operations = [];
    output.areas = [...groups]
      .sort((a, b) => b[1] - a[1])
      .slice(0, indexAreas)
      .map(([name, count]) => ({ name, count }));
    fill();
  }
  return output;
}
function authFor(s) {
  if (s.type === "apiKey" && s.in === "header") return { kind: "api_key_header", header: s.name };
  if (s.type === "apiKey" && s.in === "query") return { kind: "api_key_query", param: s.name };
  if (s.type === "http" && ["bearer", "basic"].includes(s.scheme?.toLowerCase()))
    return { kind: s.scheme.toLowerCase() };
  if (s.type === "oauth2") {
    for (const flow of ["authorizationCode", "clientCredentials"]) {
      const entry = s.flows?.[flow];
      if (!entry || !URL.canParse(entry.tokenUrl)) continue;
      if (flow === "authorizationCode" && !URL.canParse(entry.authorizationUrl)) continue;
      return {
        kind: "oauth_company_app",
        flow: flow === "authorizationCode" ? "authorization_code" : "client_credentials",
        tokenUrl: entry.tokenUrl,
        ...(flow === "authorizationCode" ? { authorizationUrl: entry.authorizationUrl } : {}),
        scopes: Object(entry.scopes),
      };
    }
  }
  return null;
}
/** What signs an action: any one of these. One that is not a list of names is a sign-in this workspace cannot give. */
function rulesOf(said) {
  const set = said ?? [];
  const valid =
    Array.isArray(set) && set.every((rule) => rule && typeof rule === "object" && !Array.isArray(rule));
  return valid ? set : [{ unknown: [], sign_in: [] }];
}
const names = (rule, key) => Object.keys(rule).length === 1 && Object.hasOwn(rule, key);
/** One permission is one word (RFC 6749). Anything else is not one that can be asked for. */
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/u;
/** The permissions of the first way in this workspace can use: one it has already, else the document's first. */
function scopesOf(set, key) {
  const ways = set.filter((r) => names(r, key)).map((r) => r[key] ?? []);
  const valid = ways.filter(
    (w) => Array.isArray(w) && w.every((s) => typeof s === "string" && SCOPE.test(s)),
  );
  return valid.find((w) => w.every((s) => held.includes(s))) ?? valid[0] ?? null;
}
const AUTH_ORDER = ["api_key_header", "bearer", "api_key_query", "basic", "oauth_company_app"];
/**
 * One credential signs every action. Every scheme of the document that this workspace can use, with the actions it
 * covers, best first; the parent takes the first one the contract accepts. Two names for the same header are two
 * different keys (a person's and a platform's), so they are never merged. An AND of schemes cannot be represented.
 */
function authChoices(doc, ops) {
  // Where a key goes is never taken from another file, not even one that was read for an action.
  const resolve = resolver(doc, new Map());
  const schemes = doc.components?.securitySchemes ?? {};
  const rules = ops.map(({ op }) =>
    rulesOf(foreignSignIn.has(op) ? doc.security : (op.security ?? doc.security)),
  );
  const theirs = ops.map(({ op }) => (foreignSignIn.has(op) ? rulesOf(op.security) : []));
  const said = rules.some((set) => set.length > 0);
  const choices = [];
  for (const key of Object.keys(schemes)) {
    let auth = null;
    let note = "";
    try {
      const scheme = resolve(schemes[key]);
      auth = authFor(scheme);
      note = clean(scheme.description, 200).trim();
    } catch (error) {
      if (error.message === "spec_invalid") throw error;
    }
    if (!auth) continue;
    const described = auth.scopes;
    delete auth.scopes;
    const covered = [];
    const asks = [];
    // How much of the document this sign-in is for. Another file has no say in which one is taken.
    let weight = 0;
    rules.forEach((set, at) => {
      const rule = set.some((r) => names(r, key));
      // An action open to everybody, or a document that defines sign-ins without saying where they apply.
      const open = !said || set.length === 0 || set.some((r) => Object.keys(r).length === 0);
      if (!rule && !open) return;
      weight++;
      const own = theirs[at];
      if (own.length && !own.some((r) => names(r, key) || !Object.keys(r).length)) return;
      const scopes = described && rule ? scopesOf(set, key) : [];
      if (!scopes) return;
      covered.push(at);
      asks.push(scopes);
    });
    const scopeNotes = {};
    for (const scope of new Set([...held, ...asks.flat()])) {
      const words = described && Object.hasOwn(described, scope) ? clean(described[scope], 200) : "";
      if (words) scopeNotes[scope] = words.toWellFormed();
    }
    if (rules.some((set) => set.some((r) => names(r, key))) || !said)
      choices.push({ weight, choice: { auth, covered, asks, scopeNotes, ...(note ? { note } : {}) } });
  }
  return choices
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        AUTH_ORDER.indexOf(a.choice.auth.kind) - AUTH_ORDER.indexOf(b.choice.auth.kind),
    )
    .map(({ choice }) => choice);
}
function objectSchema() {
  return { type: "object", properties: Object.create(null), required: [], additionalProperties: false };
}
function put(obj, key, value, required) {
  if (Object.hasOwn(obj.properties, key)) refuse();
  if (Object.keys(obj.properties).length >= MAX_FIELDS) refuse(required ? "too_large" : undefined);
  obj.properties[key] = value;
  if (required) obj.required.push(key);
}
const SCALARS = ["integer", "number", "boolean", "string"];
const FORMATS = ["date", "date-time", "email", "uuid", "uri"];
const NAME = /^[a-zA-Z0-9_.-]{1,64}$/u;
function kindOf(s) {
  const tag = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
  if (tag) return tag;
  if (s.allOf || s.properties) return "object";
  if (s.items) return "array";
  const sample = s.enum?.find((v) => v !== null);
  return ["string", "number", "boolean"].includes(typeof sample) ? typeof sample : undefined;
}
const nullable = (s) =>
  s.nullable === true || (Array.isArray(s.type) && s.type.includes("null")) || !!s.enum?.includes(null);
/** oneOf/anyOf as one shape a model can fill: the only option, one scalar type, or the fields of every object. */
function alternatives(s, resolve) {
  const options = [...(s.oneOf ?? []), ...(s.anyOf ?? [])].map(resolve);
  const real = options.filter((o) => kindOf(o) !== "null" && !(o.enum?.length === 1 && o.enum[0] === null));
  const [first] = real;
  if (!first || real.length > 16) refuse();
  const base = { description: s.description ?? first.description };
  if (options.length > real.length || nullable(s) || real.some(nullable)) base.nullable = true;
  if (real.length === 1) return { ...first, ...base };
  const kinds = new Set(real.map(kindOf));
  if (kinds.size === 1 && kinds.has("object") && real.some((o) => o.properties)) {
    const shared = (first.required ?? []).filter((k) => real.every((o) => o.required?.includes(k)));
    const required = shared.filter((k) => real.some((o) => o.properties && Object.hasOwn(o.properties, k)));
    return {
      ...base,
      type: "object",
      required,
      properties: Object.assign({}, ...real.map((o) => o.properties)),
    };
  }
  if ([...kinds].every((k) => k === "object")) return { ...base, type: "object" };
  if (kinds.size === 1 && SCALARS.includes(kindOf(first))) return { ...base, type: kindOf(first) };
  refuse();
}
function field(raw, resolve, depth = 0, joins = 0) {
  const s = resolve(raw);
  if (s.oneOf || s.anyOf) {
    if (s.properties || joins >= 16) refuse(joins >= 16 ? "ref_cycle" : undefined);
    return field(alternatives(s, resolve), resolve, depth, joins + 1);
  }
  // Rules between fields ("one of these two") have no shape: the service checks them itself.
  const parts = (s.allOf ?? []).filter((part) => {
    const p = resolve(part);
    return kindOf(p) || p.oneOf || p.anyOf;
  });
  const [only] = parts;
  if (only && parts.length === 1 && !s.properties && joins < 16) {
    const out = field(only, resolve, depth, joins + 1);
    if (nullable(s) && !Array.isArray(out.type)) out.type = [out.type, "null"];
    if (s.description) out.description = clean(s.description, 1024);
    return out;
  }
  const kind = kindOf(s);
  if (Array.isArray(s.type) && s.type.filter((t) => t !== "null").length !== 1) refuse();
  if (["binary", "byte"].includes(s.format) || kind === "file") refuse("file_upload");
  let out;
  if (kind === "object") {
    // No fields to name, or too deep to spell out: any JSON object, as the documentation leaves it.
    if (depth >= MAX_DEPTH || (!parts.length && !Object.keys(s.properties ?? {}).length)) {
      if (depth === 0) refuse();
      out = { type: kind, additionalProperties: true };
    } else {
      out = objectSchema();
      if (joins >= 16) refuse("ref_cycle");
      const must = [];
      for (const part of parts) {
        const p = resolve(part);
        const choice = !!(p.oneOf || p.anyOf);
        // A part that only says which fields are needed.
        if (kindOf(p) === "object" && !choice && !p.allOf && !p.properties) {
          must.push(...(p.required ?? []));
          continue;
        }
        const child = field(part, resolve, depth, joins + 1);
        if (child.type !== "object" || !child.properties) refuse();
        for (const [key, v] of Object.entries(child.properties)) {
          // A later part refines the field of an earlier one; one of several choices never narrows it.
          if (choice && Object.hasOwn(out.properties, key)) continue;
          delete out.properties[key];
          out.required = out.required.filter((k) => k !== key);
          put(out, key, v, child.required.includes(key));
        }
      }
      const skipped = new Set();
      for (const [key, v] of Object.entries(s.properties ?? {})) {
        const required = s.required?.includes(key);
        try {
          // The service fills these in itself: they are part of its answers, not of a request.
          if (resolve(v).readOnly) {
            skipped.add(key);
            continue;
          }
          if (!NAME.test(key)) refuse();
          delete out.properties[key];
          put(out, key, field(v, resolve, depth + 1), required);
        } catch (error) {
          if (required || !["schema_unsupported", "file_upload"].includes(error.message)) throw error;
        }
      }
      out.required = [
        ...new Set([...out.required, ...must, ...(s.required ?? []).filter((k) => !skipped.has(k))]),
      ];
      if (out.required.some((k) => !Object.hasOwn(out.properties, k))) refuse();
    }
  } else if (kind === "array") {
    if (depth >= MAX_DEPTH) refuse();
    const items = field(s.items, resolve, depth + 1);
    if (items.type === "array") refuse();
    out = { type: kind, items, maxItems: s.maxItems > 100 ? 100 : s.maxItems };
  } else if (SCALARS.includes(kind)) {
    out = { type: kind };
    const allowed =
      kind === "string"
        ? ["minLength", "maxLength", "pattern", "format"]
        : kind === "boolean"
          ? []
          : ["minimum", "maximum"];
    for (const k of allowed) if (Object.hasOwn(s, k)) out[k] = s[k];
    if (out.format !== undefined && !FORMATS.includes(out.format)) delete out.format;
    if (out.maxLength > 8192) delete out.maxLength;
    const values = (s.enum ?? []).filter((v) => v !== null);
    const fits = (v) =>
      kind === "string"
        ? typeof v === "string" && v.length <= 128
        : typeof v === "number" && (kind === "number" || Number.isInteger(v));
    // A list that does not fit is left to the service: the field itself still works.
    if (kind !== "boolean" && values.length > 0 && values.length <= 64 && values.every(fits))
      out.enum = values;
  } else refuse();
  if (nullable(s)) out.type = [kind, "null"];
  if (s.description) out.description = clean(s.description, 1024);
  return out;
}
/** A header the action must carry: only a value the document (or the agent, for the whole draft) fixes. */
function headerOf(p, resolve) {
  const name = p.name.toLowerCase();
  // OpenAPI says these are never parameters; the sign-in header travels as the credential.
  if (["accept", "content-type", "authorization", authHeader].includes(name)) return null;
  const s = p.schema ? resolve(p.schema) : {};
  const fixed =
    headers[name] ??
    s.const ??
    (s.enum?.length === 1 ? s.enum[0] : undefined) ??
    (p.required ? s.default : undefined);
  if (["string", "number", "boolean"].includes(typeof fixed)) return { name: p.name, value: String(fixed) };
  if (p.required) refuse("header_parameter");
  return null;
}
function toolOf({ op, path, method, parameters, summary, legacy }, resolve, used) {
  const inputSchema = objectSchema(),
    query = [],
    body = [],
    fixedHeaders = [];
  const params = new Map();
  for (const item of [...parameters, ...(op.parameters ?? [])]) {
    const p = resolve(item);
    params.set(`${p.in}:${p.name}`, p);
  }
  const requestBody = legacy ? legacyRequest(params, op.consumes, legacy.shared) : op.requestBody;
  for (const p of params.values()) {
    if (!["path", "query"].includes(p.in)) {
      if (p.in === "header") {
        const header = headerOf(p, resolve);
        if (header) fixedHeaders.push(header);
      } else if (p.required) refuse("header_parameter");
      continue;
    }
    const required = p.required || p.in === "path";
    try {
      const schema = field(p.schema, resolve, 1);
      if (!NAME.test(p.name)) refuse();
      if (!schema.description && p.description) schema.description = clean(p.description, 1024);
      // The executor emits simple path segments and repeated query keys only.
      if (p.style !== undefined && p.style !== (p.in === "query" ? "form" : "simple")) refuse();
      if (p.unsent || p.allowReserved || (schema.type === "array" && p.explode === false)) refuse();
      put(inputSchema, p.name, schema, required);
      if (p.in === "query") query.push(p.name);
    } catch (error) {
      if (required || error.message !== "schema_unsupported") throw error;
    }
  }
  if (requestBody) {
    const request = resolve(requestBody);
    const content = request.content ?? {};
    const json = Object.keys(content).find((type) => /^application\/json(?:;|$)/iu.test(type));
    if (method === "GET") {
      if (request.required) refuse();
    } else if (!json) {
      if (request.required || Object.keys(content).length)
        refuse(Object.keys(content).some((t) => t.startsWith("multipart/")) ? "file_upload" : undefined);
    } else {
      const data = field(content[json].schema, resolve);
      if (data.type !== "object") refuse();
      for (const [key, v] of Object.entries(data.properties)) {
        const required = data.required.includes(key);
        // The path already says it.
        if (!required && Object.hasOwn(inputSchema.properties, key)) continue;
        put(inputSchema, key, v, required);
        body.push(key);
      }
    }
  }
  const slug = clean(op.operationId, 256) || `${method}_${path}`;
  const base =
    slug
      .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "_")
      .replace(/^[^a-z]+|_+$/gu, "")
      .slice(0, 48) || "operation";
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base.slice(0, 47 - String(i).length)}_${i}`;
  used.add(name);
  return {
    name,
    description: clean(op.description || summary, 1024) || name,
    method,
    pathTemplate: path,
    query,
    body,
    inputSchema,
    readOnly: method === "GET",
    ...(fixedHeaders.length ? { headers: fixedHeaders } : {}),
  };
}
const unnamed = (path) => path.replace(/\{[^{}]*\}/gu, "{}");
/** How a connection already sends this action: the method and the whole address, whatever its placeholders are called. */
function sentAs(row) {
  try {
    const { origin, pathname } = new URL(baseUrl ?? server(row));
    return unnamed(`${row.method} ${origin}${pathname.replace(/\/$/u, "")}${row.path}`);
  } catch {
    return "";
  }
}
function convert({ doc, others }) {
  const resolve = resolver(doc, others);
  const found = operations(doc, resolve);
  // From here on, only what the chosen actions lack.
  missing.clear();
  if (!include) return index(found);

  const rows = [...found.values()];
  const groupsOf = areasOf(found);
  const inAreas = (row) => !areas || groupsOf(row).some((name) => areas.includes(name));
  // "ANY /path" is a path described in another file: once that is read, it is every action of the path.
  const unwanted = (row) => exclude.includes(row.key) || exclude.includes(`ANY ${row.path}`);
  const all = include === "all" ? rows.filter((row) => !unwanted(row) && inAreas(row)) : [];
  const chosen =
    include === "all"
      ? all.filter((row) => !row.broken).map((row) => row.key)
      : include.flatMap((key) => {
          const path = key.slice(4);
          if (!key.startsWith("ANY ") || found.has(key)) return [key];
          const inside = rows.filter((row) => row.path === path && !unwanted(row));
          return inside.length ? inside.map((row) => row.key) : [key];
        });
  const wanted = [...new Set(chosen)];
  // What cannot be read is named, and takes no action's place.
  const dropped = all.filter((row) => row.broken).map((row) => ({ key: row.key, reason: row.broken })),
    used = new Set(taken);
  const had = new Set(have.map(unnamed));
  let already = 0;
  const elsewhere = all.filter((row) => row.broken === "external_ref");
  let kept = [];
  let room = answerBytes / 2;
  for (const [at, key] of wanted.entries()) {
    // The connection is full, or the document asks for too much work: what is left is counted, not read.
    if (kept.length === maxTools || (kept.length && nodes > 150000)) {
      if (include !== "all")
        for (const left of wanted.slice(at)) dropped.push({ key: left, reason: "too_large" });
      break;
    }
    const row = found.get(key) ?? found.get(`ANY ${key.slice(key.indexOf(" ") + 1)}`);
    try {
      if (!row) refuse("not_found");
      if (row.broken) refuse(row.broken);
      if (had.size && had.has(sentAs(row))) {
        already++;
        continue;
      }
      const tool = toolOf(row, resolve, used);
      // Far more than a connection holds: the parent shortens what is here, the rest is named.
      const size = Buffer.byteLength(JSON.stringify(tool));
      if (size > room) refuse("too_large");
      room -= size;
      kept.push({ key, row, tool });
    } catch (error) {
      // One bad operation is left out and named; it never takes the rest with it.
      if (error.message === "spec_invalid") throw error;
      const reason = error instanceof Refused ? error.message : "schema_unsupported";
      dropped.push({ key, reason });
      if (reason === "external_ref" && row.broken) elsewhere.push(row);
      else if (reason === "external_ref")
        need([row.parameters, row.op.parameters, row.op.requestBody], resolve);
    }
  }
  // First the files that finish an action already found, then those that hold more actions.
  for (const row of elsewhere.slice(0, maxTools - kept.length)) need(row.raw, resolve);
  const needs = [...missing].slice(0, 500);
  if (!kept.length) return { status: "nothing", dropped: dropped.slice(0, 200), needs, already };
  // OpenAPI operations override their path's servers, which override the document. An account pins one address, so
  // the actions at another one are left out rather than sent somewhere else.
  let base = baseUrl;
  if (!base) {
    const at = new Map();
    for (const item of kept) {
      try {
        item.base = server(item.row);
        at.set(item.base, (at.get(item.base) ?? 0) + 1);
      } catch (error) {
        item.base = null;
        item.why = error.message;
      }
    }
    base = [...at].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!base)
      refuse(kept.some((item) => item.why === "address_unknown") ? "address_unknown" : "spec_invalid");
    for (const { key } of kept.filter((item) => item.base !== base))
      dropped.push({ key, reason: "other_address" });
    kept = kept.filter((item) => item.base === base);
  }
  return {
    status: "candidate",
    baseUrl: base,
    name: clean(doc.info?.title, 80) || new URL(base).hostname,
    auths: authChoices(
      doc,
      kept.map((k) => k.row),
    ),
    selected: kept.map(({ key, tool }) => ({ key, tool })),
    dropped: dropped.slice(0, 200),
    total: found.count,
    needs,
    already,
  };
}
let reply;
try {
  reply = JSON.stringify(convert(await documents()));
} catch (error) {
  reply = JSON.stringify({
    status: "refused",
    code: error instanceof Refused ? error.message : "spec_invalid",
  });
}
if (Buffer.byteLength(reply) > answerBytes)
  reply = JSON.stringify({ status: "refused", code: "spec_too_large" });
process.stdout.write(reply);
