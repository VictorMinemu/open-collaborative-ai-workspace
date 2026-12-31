// One document per process. The parent passes the resolved YAML entry and a closed selection.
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
  maxBytes,
  answerBytes,
  indexRows,
  indexBytes,
  maxTools,
} = JSON.parse(options);
const MAX_FIELDS = 64;
const MAX_DEPTH = 3;
class Refused extends Error {}
function refuse(code = "schema_unsupported") {
  throw new Refused(code);
}
async function document() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxBytes) refuse("spec_too_large");
    chunks.push(chunk);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)).trimStart();
  const data = text.startsWith("{")
    ? JSON.parse(text)
    : (await import(yaml)).parse(text, {
        maxAliasCount: 50,
        uniqueKeys: true,
        schema: "core",
        merge: false,
        prettyErrors: false,
      });
  if (!/^3\.[01]\.\d+$/u.test(data?.openapi)) refuse("unsupported_spec");
  return data;
}
const clean = (v, n) =>
  typeof v === "string"
    ? v
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, n)
    : "";
let nodes = 0;
function resolver(doc) {
  return function resolve(input) {
    let item = input;
    const seen = new Set();
    while (item && typeof item === "object") {
      if (++nodes > 200000) refuse("spec_invalid");
      if (!Object.hasOwn(item, "$ref")) return item;
      const ref = item.$ref;
      if (typeof ref !== "string" || !ref.startsWith("#/")) refuse("external_ref");
      if (seen.has(ref) || seen.size >= 16) refuse("ref_cycle");
      seen.add(ref);
      item = doc;
      for (const raw of ref.slice(2).split("/")) {
        const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
        if (!item || !Object.hasOwn(item, key)) refuse();
        item = item[key];
      }
    }
    refuse();
  };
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
function operations(doc, resolve) {
  const found = new Map();
  // Every operation the document has, also those that are not read: a part is never counted as the whole.
  found.count = 0;
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    if (path.startsWith("x-")) continue;
    const readable = /^\/\S*$/u.test(path) && path.length <= 512;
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
          method: "ANY",
          key,
          path,
          summary: "",
          parameters: [],
        });
      continue;
    }
    for (const verb of ["get", "post", "put", "patch", "delete"]) {
      let op = methods[verb];
      if (!op) continue;
      found.count++;
      if (!readable || found.size === 2000) continue;
      const method = verb.toUpperCase(),
        key = `${method} ${path}`;
      let broken = null;
      try {
        op = resolve(op);
      } catch (error) {
        if (error.message === "spec_invalid") throw error;
        broken = error.message;
      }
      const summary = clean(op.summary || op.description, 200);
      found.set(key, {
        op,
        broken,
        servers: op.servers ?? methods.servers ?? doc.servers,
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
function index(found) {
  const rows = [];
  const needle = filter?.toLowerCase() ?? "";
  for (const { key, method, summary, op } of found.values()) {
    if (
      needle &&
      ![key, summary, op.operationId, ...(Array.isArray(op.tags) ? op.tags : [])].some(
        (s) => typeof s === "string" && s.toLowerCase().includes(needle),
      )
    )
      continue;
    rows.push({ key, summary, readOnlyCandidate: method === "GET" });
  }
  rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const output = {
    status: "index",
    operations: [],
    total: needle ? rows.length : found.count,
    truncated: false,
  };
  let bytes = Buffer.byteLength(JSON.stringify(output));
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > indexBytes || output.operations.length === indexRows) {
      output.truncated = true;
      break;
    }
    output.operations.push(row);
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
      };
    }
  }
  return null;
}
const AUTH_ORDER = ["api_key_header", "bearer", "api_key_query", "basic", "oauth_company_app"];
/**
 * One credential signs every action. Every scheme of the document that this workspace can use, with the actions it
 * covers, best first; the parent takes the first one the contract accepts. Two names for the same header are two
 * different keys (a person's and a platform's), so they are never merged. An AND of schemes cannot be represented.
 */
function authChoices(doc, ops, resolve) {
  const schemes = doc.components?.securitySchemes ?? {};
  const rules = ops.map(({ op }) => op.security ?? doc.security ?? []);
  const said = rules.some((set) => set.length > 0);
  const choices = [];
  for (const key of Object.keys(schemes)) {
    let auth = null;
    try {
      auth = authFor(resolve(schemes[key]));
    } catch (error) {
      if (error.message === "spec_invalid") throw error;
    }
    if (!auth) continue;
    const covered = [];
    const scopes = new Set();
    rules.forEach((set, at) => {
      const rule = set.find((r) => Object.keys(r).length === 1 && Object.hasOwn(r, key));
      // An action open to everybody, or a document that defines sign-ins without saying where they apply.
      const open = !said || set.length === 0 || set.some((r) => Object.keys(r).length === 0);
      if (!rule && !open) return;
      covered.push(at);
      for (const scope of rule?.[key] ?? []) scopes.add(scope);
    });
    if (auth.kind === "oauth_company_app") auth.scopes = [...scopes];
    if (rules.some((set, at) => set.length > 0 && covered.includes(at)) || !said)
      choices.push({ auth, covered });
  }
  return choices.sort(
    (a, b) =>
      b.covered.length - a.covered.length ||
      AUTH_ORDER.indexOf(a.auth.kind) - AUTH_ORDER.indexOf(b.auth.kind),
  );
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
function toolOf({ op, path, method, parameters, summary }, resolve, used) {
  const inputSchema = objectSchema(),
    query = [],
    body = [],
    fixedHeaders = [];
  const params = new Map();
  for (const item of [...parameters, ...(op.parameters ?? [])]) {
    const p = resolve(item);
    params.set(`${p.in}:${p.name}`, p);
  }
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
      // The executor emits simple path segments and repeated query keys only.
      if (p.style !== undefined && p.style !== (p.in === "query" ? "form" : "simple")) refuse();
      if (p.allowReserved || (schema.type === "array" && p.explode === false)) refuse();
      put(inputSchema, p.name, schema, required);
      if (p.in === "query") query.push(p.name);
    } catch (error) {
      if (required || error.message !== "schema_unsupported") throw error;
    }
  }
  if (op.requestBody) {
    const request = resolve(op.requestBody);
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
function convert(doc) {
  const resolve = resolver(doc);
  const found = operations(doc, resolve);
  if (!include) return index(found);

  const all = include === "all" ? [...found.values()].filter(({ key }) => !exclude.includes(key)) : [];
  // What cannot be read is named, and takes no action's place.
  const wanted =
    include === "all"
      ? all
          .filter((row) => !row.broken)
          .slice(0, maxTools)
          .map((row) => row.key)
      : include;
  const dropped = all.filter((row) => row.broken).map((row) => ({ key: row.key, reason: row.broken })),
    used = new Set();
  let kept = [];
  for (const key of wanted) {
    try {
      const row = found.get(key);
      if (!row) refuse("not_found");
      if (row.broken) refuse(row.broken);
      kept.push({ key, row, tool: toolOf(row, resolve, used) });
    } catch (error) {
      // One bad operation is left out and named; it never takes the rest with it.
      if (error.message === "spec_invalid") throw error;
      dropped.push({ key, reason: error instanceof Refused ? error.message : "schema_unsupported" });
    }
  }
  if (!kept.length) return { status: "nothing", dropped: dropped.slice(0, 200) };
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
      resolve,
    ),
    selected: kept.map(({ key, tool }) => ({ key, tool })),
    dropped: dropped.slice(0, 200),
    total: found.count,
  };
}
let reply;
try {
  reply = JSON.stringify(convert(await document()));
} catch (error) {
  reply = JSON.stringify({
    status: "refused",
    code: error instanceof Refused ? error.message : "spec_invalid",
  });
}
if (Buffer.byteLength(reply) > answerBytes)
  reply = JSON.stringify({ status: "refused", code: "spec_too_large" });
process.stdout.write(reply);
