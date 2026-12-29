import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { typedWorkspaceRoute, WorkspaceAuthRequest, workspaceOperation } from "@ocw/contracts";
import { describe, expect, it } from "vitest";

/**
 * ADR-0116 (D-A7): every API call the web app makes must also work from the installed desktop client. This scans the
 * web source for `api.get|post|put|patch|del|postRaw(...)` and `privateRequest(...)`, resolves each call's path and
 * asserts that `workspaceOperation` accepts it (a typed operation or the generic member fallback). A call that
 * cannot work from the desktop is listed in EXCEPTIONS with its reason; a call whose path the scanner cannot resolve
 * is listed in UNRESOLVED with a hand-written sample path, which is asserted the same way.
 */

const root = fileURLToPath(new URL("..", import.meta.url));
const ID = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5b";

/** `relative file :: first-argument source text` → why it does not need (or cannot have) a desktop operation. */
const EXCEPTIONS: Record<string, string> = {
  // Approving a device-code pairing enrolls a new device under the viewer: denylisted (WORKSPACE_GENERIC_DENYLIST),
  // done in the browser where the code is entered.
  'lib/workzone-queries.ts :: "/api/v1/devices/pairings/lookup"': "device pairing stays on the web",
  'lib/workzone-queries.ts :: "/api/v1/devices/pairings/approve"': "device pairing stays on the web",
  'lib/workzone-queries.ts :: "/api/v1/devices/pairings/deny"': "device pairing stays on the web",
};

/**
 * `relative file :: first-argument source text` → the `METHOD /api/v1/...` samples the call really sends. These are
 * pass-through helpers whose path comes from their callers; a query value in a sample stands for a runtime value.
 */
const UNRESOLVED: Record<string, string[]> = {
  // ADR-0169: what an app asks through its port; `app-bridge.ts` builds every path from checked ids.
  "components/apps/app-frame.tsx :: path": [
    `POST /api/v1/apps/${ID}/query`,
    `POST /api/v1/apps/${ID}/summary`,
    `GET /api/v1/apps/${ID}/rows/issues/${ID}`,
    `POST /api/v1/apps/${ID}/rows`,
    `PATCH /api/v1/apps/${ID}/rows/${ID}`,
    `POST /api/v1/apps/${ID}/rows/${ID}/remove`,
  ],
  "components/files/server-preview.tsx :: path": [
    "GET /api/v1/files/media?ref=x",
    "GET /api/v1/files/table?ref=x",
    "GET /api/v1/files/table/text?ref=x",
  ],
  "components/local-folders/folder-stop.tsx :: url": [`POST /api/v1/local-folders/sessions/${ID}/close`],
  "components/local-folders/review-api.ts :: url": [`POST /api/v1/local-folders/results/${ID}/discard`],
  // The shared QR poll (Phase 34 plan 04): the org pairing dialog's account path and the personal link's path.
  "components/messaging/pair-qr.tsx :: `${basePath}/qr`": [
    `POST /api/v1/messaging/accounts/${ID}/qr`,
    "POST /api/v1/me/whatsapp/qr",
  ],
  // Phase 34 personal WhatsApp (ADR-0145): the member's own routes, built by `url(PERSONAL_ROUTES.*)` and `chatsUrl`.
  "components/messaging/personal/api.ts :: url(PERSONAL_ROUTES.status)": ["GET /api/v1/me/whatsapp"],
  "components/messaging/personal/api.ts :: url(route)": [
    "POST /api/v1/me/whatsapp/link",
    "POST /api/v1/me/whatsapp/pair",
    "POST /api/v1/me/whatsapp/pair/cancel",
    "POST /api/v1/me/whatsapp/disconnect",
  ],
  "components/messaging/personal/api.ts :: url(PERSONAL_ROUTES.pairCode)": [
    "POST /api/v1/me/whatsapp/pair-code",
  ],
  "components/messaging/personal/api.ts :: url(PERSONAL_ROUTES.code)": ["POST /api/v1/me/whatsapp/code"],
  "components/messaging/personal/api.ts :: url(PERSONAL_ROUTES.qr)": ["POST /api/v1/me/whatsapp/qr"],
  "components/messaging/personal/api.ts :: chatsUrl({ filter, cursor })": [
    "GET /api/v1/me/whatsapp/chats?filter=x&cursor=x",
  ],
  "components/messaging/personal/api.ts :: chatsUrl({ q, filter, cursor })": [
    "GET /api/v1/me/whatsapp/chats?q=x&filter=x&cursor=x",
  ],
  "components/messaging/personal/api.ts :: url(PERSONAL_ROUTES.scope)": ["PUT /api/v1/me/whatsapp/scope"],
  "components/messaging/personal/api.ts :: url(PERSONAL_ROUTES.settings)": [
    "PATCH /api/v1/me/whatsapp/settings",
  ],
  "components/messaging/personal/api.ts :: `${url(PERSONAL_ROUTES.drafts)}/${encodeURIComponent(v.id)}`": [
    `PATCH /api/v1/me/whatsapp/drafts/${ID}`,
  ],
  "components/messaging/personal/api.ts :: url(PERSONAL_ROUTES.adminSettings)": [
    "PUT /api/v1/messaging/personal-settings",
  ],
  "components/messaging/personal/chat-picker.tsx :: chatsUrl({ filter: f, cursor })": [
    "GET /api/v1/me/whatsapp/chats?filter=x&cursor=x",
  ],
  "components/messaging/private.tsx :: path": [
    "GET /api/v1/messaging/accounts",
    `GET /api/v1/messaging/accounts/${ID}/routing`,
    "GET /api/v1/messaging/threads?cursor=x",
  ],
  "lib/ask-queries.ts :: path": [`POST /api/v1/conversations/${ID}/messages`],
  "lib/background-keys.ts :: path": [
    `GET /api/v1/bot-tasks/${ID}/background`,
    `GET /api/v1/background/${ID}/missions`,
  ],
  "lib/file-action-runner.ts :: path": ["GET /api/v1/channels", "GET /api/v1/agents/personal"],
  "lib/file-mutations.ts :: linkPath": [
    `GET /api/v1/attachments/${ID}/link`,
    `GET /api/v1/me/saved-files/${ID}/link`,
  ],
  "lib/files-queries.ts :: linkPath": [
    `GET /api/v1/attachments/${ID}/link`,
    `GET /api/v1/me/saved-files/${ID}/link`,
  ],
  'lib/files-queries.ts :: path ?? ""': [
    `GET /api/v1/attachments/${ID}/link`,
    `GET /api/v1/me/saved-files/${ID}/link`,
  ],
  'lib/keychain-queries.ts :: id ? `/api/v1/keychain/${id}` : "/api/v1/keychain"': [
    "POST /api/v1/keychain",
    `PATCH /api/v1/keychain/${ID}`,
  ],
  // privateRequest's own transport; each privateRequest call site is scanned on its own.
  "lib/private-actions.ts :: path": ["POST /api/v1/keychain", "POST /api/v1/files/preview-token"],
  "lib/search-queries.ts :: path": [
    "GET /api/v1/search/messages?q=x",
    "GET /api/v1/search/people?q=x",
    "GET /api/v1/search/ai-chats?q=x",
  ],
  "lib/work-browser-queries.ts :: WORK_BROWSER_SIGNIN_ROUTES.list": ["GET /api/v1/work-browser/signins"],
  "lib/work-browser-queries.ts :: workSignInPath(id)": [`DELETE /api/v1/work-browser/signins/${ID}`],
};

const METHODS: Record<string, string> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  del: "DELETE",
  postRaw: "POST",
};

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "e2e"].includes(entry.name) || entry.name.startsWith(".next")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    )
      out.push(full);
  }
  return out;
}

/** Blank out comments, keeping offsets, so a mention in a comment is never a call. Strings and templates stay. */
function stripComments(text: string): string {
  const out = text.split("");
  let i = 0;
  const skipString = (quote: string) => {
    i++;
    while (i < text.length && text[i] !== quote) {
      if (text[i] === "\\") i++;
      else if (quote === "`" && text[i] === "$" && text[i + 1] === "{") {
        i += 2;
        let depth = 1;
        while (i < text.length && depth) {
          const ch = text[i];
          if (ch === "'" || ch === '"' || ch === "`") {
            skipString(ch);
          } else if (ch === "{") depth++;
          else if (ch === "}") depth--;
          if (depth) i++;
        }
      }
      i++;
    }
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") out[i++] = " ";
    } else if (ch === "/" && text[i + 1] === "*") {
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] !== "\n") out[i] = " ";
        i++;
      }
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      skipString(ch);
      i++;
    } else i++;
  }
  return out.join("");
}

/** The index just after the bracket that closes the one at `start`, honoring strings and templates. */
function closing(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === "\\") i++;
    } else if (ch === "`") {
      i = templateEnd(text, i) - 1;
    } else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i + 1;
  }
  return -1;
}
function templateEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i + 1;
    else if (text[i] === "$" && text[i + 1] === "{") i = closing(text, i + 1, "{", "}") - 1;
  }
  return text.length;
}

/** Split at top-level occurrences of `sep` (outside brackets, strings and templates). */
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0,
    last = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === "\\") i++;
    } else if (ch === "`") i = templateEnd(text, i) - 1;
    else if ("([{".includes(ch!)) depth++;
    else if (")]}".includes(ch!)) depth--;
    else if (
      depth === 0 &&
      ch === sep &&
      !(sep === "+" && (text[i + 1] === "+" || text[i - 1] === "+")) &&
      !(sep === "?" && (text[i + 1] === "." || text[i + 1] === "?" || text[i - 1] === "?"))
    ) {
      parts.push(text.slice(last, i));
      last = i + 1;
    }
  }
  parts.push(text.slice(last));
  return parts;
}

type Piece = { text: string } | { hole: string };
/** The paths an expression can produce (each branch of a condition is one), or null when it has no literal base. */
type Paths = Piece[][];

interface Helper {
  params: string[];
  /** The helper's own `const` statements before its `return`. */
  locals: Map<string, string>;
  body: string;
}

interface Scope {
  /** `const NAME = <expression>` visible at the call: the nearest preceding same-file one, then imported ones. */
  consts: Map<string, string>;
  /** Helpers whose body ends in one returned expression: `function f(a) { ...; return ... }` or `const f = (a) => ...`. */
  helpers: Map<string, Helper>;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const MAX_PATHS = 16;

function product(left: Paths, right: Paths): Paths {
  return left.flatMap((a) => right.map((b) => [...a, ...b])).slice(0, MAX_PATHS);
}

/** A path expression as literal text and holes, per branch; null when it does not start from literals and known names. */
function resolve(expr: string, scope: Scope, seen = new Set<string>()): Paths | null {
  let value = expr.trim();
  while (value.startsWith("(") && closing(value, 0, "(", ")") === value.length)
    value = value.slice(1, -1).trim();
  const asked = splitTop(value, "?");
  if (asked.length > 1) {
    const [yes, ...no] = splitTop(asked.slice(1).join("?"), ":");
    if (yes === undefined || !no.length) return null;
    const a = resolve(yes, scope, seen);
    const b = resolve(no.join(":"), scope, seen);
    return a && b ? [...a, ...b].slice(0, MAX_PATHS) : null;
  }
  const parts = splitTop(value, "+").map((part) => part.trim());
  if (parts.length > 1) {
    let out: Paths = [[]];
    for (const [index, part] of parts.entries()) {
      const piece = resolve(part, scope, seen);
      // Later operands that are not literal (an id, an encoded value) are holes; the base must resolve.
      if (!piece && index === 0) return null;
      out = product(out, piece ?? [[{ hole: part }]]);
    }
    return out;
  }
  if (/^(["'])(?:\\.|(?!\1).)*\1$/s.test(value)) return [[{ text: value.slice(1, -1) }]];
  if (value.startsWith("`") && templateEnd(value, 0) === value.length) {
    let out: Paths = [[]];
    let i = 1,
      last = 1;
    while (i < value.length - 1) {
      if (value[i] === "\\") i += 2;
      else if (value[i] === "$" && value[i + 1] === "{") {
        if (i > last) out = product(out, [[{ text: value.slice(last, i) }]]);
        const end = closing(value, i + 1, "{", "}");
        const inner = value.slice(i + 2, end - 1).trim();
        out = product(out, resolve(inner, scope, seen) ?? [[{ hole: inner }]]);
        i = last = end;
      } else i++;
    }
    if (last < value.length - 1) out = product(out, [[{ text: value.slice(last, value.length - 1) }]]);
    return out;
  }
  if (IDENT.test(value)) {
    const init = seen.has(value) ? undefined : scope.consts.get(value);
    return init ? resolve(init, scope, new Set([...seen, value])) : null;
  }
  const call = /^([A-Za-z_$][\w$]*)\(/.exec(value);
  const helper = call && !seen.has(call[1]!) ? scope.helpers.get(call[1]!) : undefined;
  if (helper && closing(value, call![1]!.length, "(", ")") === value.length) {
    // Parameters shadow outer names and become holes; the helper's own consts resolve inside it.
    const consts = new Map(scope.consts);
    for (const [name, init] of helper.locals) consts.set(name, init);
    for (const param of helper.params) consts.delete(param);
    return resolve(helper.body, { ...scope, consts }, new Set([...seen, call![1]!, ...helper.params]));
  }
  return null;
}

/** The end of an expression starting at `start`: the first top-level `;`, `,` or line end that ends it. */
function expressionEnd(text: string, start: number): number {
  let depth = 0;
  for (let end = start; end < text.length; end++) {
    const ch = text[end];
    if (ch === "'" || ch === '"') {
      for (end++; end < text.length && text[end] !== ch; end++) if (text[end] === "\\") end++;
    } else if (ch === "`") end = templateEnd(text, end) - 1;
    else if ("([{".includes(ch!)) depth++;
    else if (")]}".includes(ch!)) {
      if (--depth < 0) return end;
    } else if (depth === 0 && (ch === ";" || ch === "," || ch === "\n")) {
      // A line ending in an operator, or followed by one, continues.
      if (ch === "\n" && /[+?:=]\s*$/.test(text.slice(start, end))) continue;
      if (ch === "\n" && /^\s*[+?:]/.test(text.slice(end + 1, end + 40))) continue;
      return end;
    }
  }
  return text.length;
}

interface Declared {
  name: string;
  at: number;
  init: string;
}

interface Declarations {
  consts: Declared[];
  helpers: Map<string, Helper>;
  /** Imported name → the same-repo source file it comes from. */
  imports: Map<string, string>;
}

function parameterNames(list: string): string[] {
  return splitTop(list, ",")
    .map((param) => /^\s*([A-Za-z_$][\w$]*)/.exec(param)?.[1])
    .filter((name): name is string => Boolean(name));
}

/** A block body `{ ...; return X; }` as its `const` statements and the returned expression. */
function blockHelper(params: string[], block: string): Helper | null {
  const statements = splitTop(block.trim().slice(1, -1), ";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  const returned = /^return\s+([\s\S]+)$/.exec(statements.at(-1) ?? "")?.[1];
  if (!returned) return null;
  const locals = new Map<string, string>();
  for (const statement of statements.slice(0, -1)) {
    const local = /^const ([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+)?\s*=\s*([\s\S]+)$/.exec(statement);
    if (local) locals.set(local[1]!, local[2]!);
  }
  return { params, locals, body: returned };
}

const declarationCache = new Map<string, Declarations>();

function declarations(file: string): Declarations {
  const cached = declarationCache.get(file);
  if (cached) return cached;
  const text = stripComments(readFileSync(file, "utf8"));
  const consts: Declared[] = [];
  const helpers = new Map<string, Helper>();
  const imports = new Map<string, string>();
  for (const match of text.matchAll(/\bconst ([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\n]+)?\s*=\s*/g)) {
    const start = match.index + match[0].length;
    const arrow = /^(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*(?::\s*[^=]+?)?\s*=>\s*/.exec(
      text.slice(start, start + 400),
    );
    if (arrow) {
      const params = parameterNames(arrow[1] ?? arrow[2] ?? "");
      const bodyStart = start + arrow[0].length;
      if (text[bodyStart] === "{") {
        const helper = blockHelper(params, text.slice(bodyStart, closing(text, bodyStart, "{", "}")));
        if (helper) helpers.set(match[1]!, helper);
      } else {
        const body = text.slice(bodyStart, expressionEnd(text, bodyStart)).trim();
        helpers.set(match[1]!, { params, locals: new Map(), body });
      }
      continue;
    }
    consts.push({
      name: match[1]!,
      at: match.index,
      init: text.slice(start, expressionEnd(text, start)).trim(),
    });
  }
  for (const match of text.matchAll(/\bfunction ([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = closing(text, open, "(", ")");
    const brace = text.indexOf("{", close);
    if (brace < 0 || text.slice(close, brace).includes(";")) continue;
    const helper = blockHelper(
      parameterNames(text.slice(open + 1, close - 1)),
      text.slice(brace, closing(text, brace, "{", "}")),
    );
    if (helper) helpers.set(match[1]!, helper);
  }
  for (const match of text.matchAll(/\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    const spec = match[2]!;
    const base = spec.startsWith("@/")
      ? join(root, spec.slice(2))
      : spec.startsWith(".")
        ? join(dirname(file), spec)
        : null;
    const target =
      base &&
      [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((candidate) => existsSync(candidate));
    if (!target) continue;
    for (const name of match[1]!.split(",")) {
      const local = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(name);
      if (local) imports.set(local[2] ?? local[1]!, target);
    }
  }
  const out = { consts, helpers, imports };
  declarationCache.set(file, out);
  return out;
}

/** The names visible before `at` in `file`: preceding same-file consts first, then each imported file's own names. */
function scopeAt(file: string, at: number, depth = 0): Scope {
  const own = declarations(file);
  const consts = new Map<string, string>();
  const helpers = new Map(own.helpers);
  if (depth < 2) {
    for (const target of new Set(own.imports.values())) {
      const imported = scopeAt(target, Number.POSITIVE_INFINITY, depth + 1);
      for (const [name, init] of imported.consts) if (!consts.has(name)) consts.set(name, init);
      for (const [name, helper] of imported.helpers) if (!helpers.has(name)) helpers.set(name, helper);
    }
  }
  for (const { name, at: declaredAt, init } of own.consts) if (declaredAt < at) consts.set(name, init);
  return { consts, helpers };
}

interface Call {
  key: string;
  method: string | null;
  pieces: Piece[] | null;
}

function calls(file: string): Call[] {
  const text = stripComments(readFileSync(file, "utf8"));
  const rel = relative(root, file);
  const out: Call[] = [];
  const pattern = /\b(?:api\.(get|post|put|patch|del|postRaw)|(privateRequest))\b\s*/g;
  for (const match of text.matchAll(pattern)) {
    let i = match.index + match[0].length;
    if (text[i] === "<") {
      i = closing(text, i, "<", ">");
      while (/\s/.test(text[i] ?? "")) i++;
    }
    if (text[i] !== "(") continue;
    // The defining function itself is not a call.
    if (/function\s+privateRequest\s*$/.test(text.slice(Math.max(0, match.index - 40), match.index + 14)))
      continue;
    const end = closing(text, i, "(", ")");
    const args = splitTop(text.slice(i + 1, end - 1), ",");
    const first = args[0]?.trim() ?? "";
    let method: string | null = match[1] ? METHODS[match[1]]! : "POST";
    if (match[2]) {
      const options = args.slice(2).join(",");
      const named = /\bmethod\s*:\s*(["'])(GET|POST|PUT|PATCH|DELETE)\1/.exec(options);
      if (named) method = named[2]!;
      else if (/\bmethod\b/.test(options)) method = null;
    }
    const key = `${rel} :: ${first.replace(/\s+/g, " ")}`;
    // A path chosen by a condition is checked on every branch.
    const paths = resolve(first, scopeAt(file, match.index));
    if (!paths) out.push({ key, method, pieces: null });
    else for (const pieces of paths) out.push({ key, method, pieces });
  }
  return out;
}

/** A segment value of the shape its name says (a sequence, a month, a file path), else one UUID. */
function holeSample(hole: string): string {
  if (/\b(?:seq|version|revision|index|part)\b/i.test(hole)) return "1";
  if (/\bperiod\b|\bmonth\b/i.test(hole)) return "2026-01";
  if (/path\b|Path\(/.test(hole)) return "SKILL.md";
  return ID;
}

/** A concrete sample: holes in path segments become one UUID; dynamic query values become `x`. */
function sample(pieces: Piece[]): { path: string; dynamicQuery: boolean } | null {
  // A path that starts from a runtime value (a parameter, a local variable) has no known route.
  if (!pieces.length || !("text" in pieces[0]!) || !pieces[0].text.startsWith("/")) return null;
  let path = "",
    query: string | null = null,
    dynamicQuery = false;
  pieces.forEach((piece, index) => {
    if ("text" in piece) {
      if (query === null && piece.text.includes("?")) {
        const at = piece.text.indexOf("?");
        path += piece.text.slice(0, at);
        query = piece.text.slice(at + 1);
      } else if (query === null) path += piece.text;
      else query += piece.text;
      return;
    }
    if (query !== null) {
      dynamicQuery = true;
      query += "\u0000";
      return;
    }
    const next = pieces[index + 1];
    // A hole that does not start a segment and ends the path is a whole dynamic query (or suffix): test without it.
    if (!path.endsWith("/") && (!next || ("text" in next && next.text.startsWith("?")))) {
      dynamicQuery = true;
      return;
    }
    path += holeSample(piece.hole);
  });
  if (query !== null) {
    const kept = (query as string)
      .split("&")
      .filter((pair) => pair && pair !== "\u0000" && !pair.startsWith("\u0000"))
      .map((pair) => (pair.includes("\u0000") ? `${pair.split("=")[0]}=x` : pair));
    if (kept.length) path += `?${kept.join("&")}`;
  }
  return { path, dynamicQuery };
}

function covered(method: string, path: string, dynamicQuery: boolean): boolean {
  if (!path.startsWith("/api/v1/"))
    return WorkspaceAuthRequest.options.some(
      ({ shape }) => shape.method.value === method && shape.path.value === path,
    );
  if (workspaceOperation(method, path)) return true;
  if (
    WorkspaceAuthRequest.options.some(
      ({ shape }) => shape.method.value === method && shape.path.value === path,
    )
  )
    return true;
  // A typed operation whose query values are only known at runtime.
  return dynamicQuery && typedWorkspaceRoute(method, path);
}

const scanned = sources(root)
  .flatMap(calls)
  .map(({ key, method, pieces }) => ({ key, method, sample: pieces ? sample(pieces) : null }));

describe("every web API call has a desktop operation (ADR-0116)", () => {
  const resolved = scanned.flatMap(({ key, method, sample }) =>
    method && sample ? [{ key, method, ...sample }] : [],
  );

  it("resolves enough call sites to be a meaningful guard", () => {
    expect(resolved.length).toBeGreaterThanOrEqual(300);
  });

  it("covers every resolved call, except the listed exceptions", () => {
    // A call listed in UNRESOLVED is checked by its hand-written samples below: the scanner only half-resolves it
    // (a helper whose argument is a member of a route table, e.g. `url(PERSONAL_ROUTES.status)` → `/api/v1`).
    const missing = resolved
      .filter(
        ({ key, method, path, dynamicQuery }) =>
          !(key in EXCEPTIONS) && !(key in UNRESOLVED) && !covered(method, path, dynamicQuery),
      )
      .map(({ key, method, path }) => `${key} -> ${method} ${path}`);
    expect(missing).toEqual([]);
  });

  it("lists every unresolved call with a sample that is covered", () => {
    const unresolved = scanned.filter((call) => !call.method || !call.sample).map((call) => call.key);
    expect([...new Set(unresolved)].filter((key) => !(key in UNRESOLVED) && !(key in EXCEPTIONS))).toEqual(
      [],
    );
    for (const [key, samples] of Object.entries(UNRESOLVED))
      for (const value of samples) {
        const [method = "", path = ""] = value.split(" ");
        expect(covered(method, path, path.includes("?")), `${key} -> ${value}`).toBe(true);
      }
  });

  it("keeps no stale exception or unresolved entry", () => {
    const keys = new Set(scanned.map((call) => call.key));
    expect([...Object.keys(EXCEPTIONS), ...Object.keys(UNRESOLVED)].filter((key) => !keys.has(key))).toEqual(
      [],
    );
    expect(Object.keys(UNRESOLVED).filter((key) => key in EXCEPTIONS)).toEqual([]);
  });
});
