// One document per process. The parent passes the resolved YAML entry and a closed selection.
for (const method of ["log", "info", "warn", "error", "debug", "trace", "dir"])
  console[method] = () => undefined;
const [yaml, options] = process.argv.slice(2);
const { specUrl, include, filter, maxBytes, answerBytes, indexRows, indexBytes } = JSON.parse(options);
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
      if (++nodes > 20000) refuse("spec_invalid");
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
  const raw = (target?.url ?? "/").replace(/\{([^{}]+)\}/gu, (_, k) => {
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
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    if (!/^\/\S*$/u.test(path) || path.length > 512) continue;
    let methods;
    try {
      methods = resolve(item);
    } catch (error) {
      if (error.message === "spec_invalid") throw error;
      continue;
    }
    for (const verb of ["get", "post", "put", "patch", "delete"]) {
      const op = methods[verb];
      if (!op) continue;
      const method = verb.toUpperCase(),
        key = `${method} ${path}`;
      const summary = clean(op.summary || op.description, 200);
      found.set(key, {
        op,
        servers: op.servers ?? methods.servers ?? doc.servers,
        method,
        key,
        path,
        summary,
        parameters: methods.parameters ?? [],
      });
      if (found.size === 2000) return found;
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
  const output = { status: "index", operations: [], total: rows.length, truncated: false };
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
// A single credential must work on every selected operation. An AND of multiple schemes cannot be represented.
function sharedAuth(doc, ops, resolve) {
  const schemes = doc.components?.securitySchemes ?? {};
  const allowed = ops.map(({ op }) =>
    (op.security ?? doc.security ?? [])
      .filter((rule) => Object.keys(rule).length === 1)
      .map((rule) => Object.keys(rule)[0]),
  );
  const choices = [];
  for (const key of allowed[0] ?? []) {
    if (!allowed.every((set) => set.includes(key)) || !Object.hasOwn(schemes, key)) continue;
    const auth = authFor(resolve(schemes[key]));
    if (auth?.kind === "oauth_company_app")
      auth.scopes = [
        ...new Set(
          ops.flatMap(
            ({ op }) =>
              (op.security ?? doc.security).find(
                (rule) => Object.keys(rule).length === 1 && Object.hasOwn(rule, key),
              )[key],
          ),
        ),
      ];
    if (auth) choices.push(auth);
  }
  for (const kind of ["api_key_header", "bearer", "api_key_query", "basic", "oauth_company_app"]) {
    const selected = choices.find((s) => s.kind === kind);
    if (selected) return selected;
  }
  refuse("unsupported_auth");
}
function objectSchema() {
  return { type: "object", properties: Object.create(null), required: [], additionalProperties: false };
}
function put(obj, key, value, required) {
  if (Object.hasOwn(obj.properties, key)) refuse();
  obj.properties[key] = value;
  if (required) obj.required.push(key);
}
function field(raw, resolve, depth = 0, joins = 0) {
  const s = resolve(raw);
  if (s.oneOf || s.anyOf || s.not || s.readOnly) refuse();
  const kind = Array.isArray(s.type) ? s.type[0] : (s.type ?? (s.allOf ? "object" : undefined));
  if (depth >= 3 && (kind === "object" || kind === "array")) refuse();
  let out;
  if (kind === "object") {
    out = objectSchema();
    if (joins >= 16) refuse("ref_cycle");
    for (const part of s.allOf ?? []) {
      const child = field(part, resolve, depth, joins + 1);
      if (child.type !== "object") refuse();
      for (const [key, v] of Object.entries(child.properties)) put(out, key, v, child.required.includes(key));
    }
    for (const [key, v] of Object.entries(s.properties ?? {})) {
      const required = s.required?.includes(key);
      try {
        put(out, key, field(v, resolve, depth + 1), required);
      } catch (error) {
        if (required || error.message !== "schema_unsupported") throw error;
      }
    }
    if (s.required?.some((k) => !Object.hasOwn(out.properties, k))) refuse();
  } else if (kind === "array") {
    const items = field(s.items, resolve, depth + 1);
    if (items.type === "array") refuse();
    out = { type: kind, items, maxItems: s.maxItems };
  } else if (["integer", "number", "boolean", "string"].includes(kind)) {
    out = { type: kind };
    const allowed =
      kind === "string"
        ? ["enum", "minLength", "maxLength", "pattern", "format"]
        : kind === "boolean"
          ? []
          : ["enum", "minimum", "maximum"];
    for (const k of allowed) if (Object.hasOwn(s, k)) out[k] = s[k];
  } else refuse();
  if (s.nullable || (Array.isArray(s.type) && s.type.length === 2 && s.type[1] === "null"))
    out.type = [kind, "null"];
  else if (Array.isArray(s.type)) refuse();
  if (s.description) out.description = clean(s.description, 1024);
  return out;
}
function toolOf({ op, path, method, parameters, summary }, resolve, used) {
  const inputSchema = objectSchema(),
    query = [],
    body = [];
  const params = new Map();
  for (const item of [...parameters, ...(op.parameters ?? [])]) {
    const p = resolve(item);
    params.set(`${p.in}:${p.name}`, p);
  }
  for (const p of params.values()) {
    if (!["path", "query"].includes(p.in)) {
      if (p.required) refuse();
      continue;
    }
    const required = p.required || p.in === "path";
    try {
      const schema = field(p.schema, resolve, 1);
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
    const data = field(resolve(op.requestBody).content?.["application/json"]?.schema, resolve);
    if (data.type !== "object" || method === "GET") refuse();
    for (const [key, v] of Object.entries(data.properties)) {
      put(inputSchema, key, v, data.required.includes(key));
      body.push(key);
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
  };
}
function convert(doc) {
  const resolve = resolver(doc);
  const found = operations(doc, resolve);
  if (!include) return index(found);

  const kept = [],
    dropped = [],
    used = new Set();
  for (const key of include) {
    try {
      const row = found.get(key);
      if (!row) refuse();
      kept.push({ key, row, tool: toolOf(row, resolve, used) });
    } catch (error) {
      if (!(error instanceof Refused) || error.message === "spec_invalid") throw error;
      dropped.push({ key, reason: error.message });
    }
  }
  if (!kept.length) refuse("spec_invalid");
  // OpenAPI operations override their path's servers, which override the document.
  // An account pins exactly one base and cannot silently reroute an operation.
  const bases = new Set(kept.map(({ row }) => server(row)));
  if (bases.size !== 1) refuse("spec_invalid");
  const [baseUrl] = bases;
  return {
    status: "candidate",
    baseUrl,
    name: clean(doc.info?.title, 80) || new URL(baseUrl).hostname,
    auth: sharedAuth(
      doc,
      kept.map((k) => k.row),
      resolve,
    ),
    selected: kept.map(({ key, tool }) => ({ key, tool })),
    dropped,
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
