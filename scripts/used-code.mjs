// Which code a test used, for `pnpm verify`. Every API integration test boots the whole server, so its import graph
// covers all of `apps/api`: any edit there would rerun them all. A recorded run knows more: which functions ran and
// which exports were read (`vitest/used-code-recorder.mjs`). Its pass still holds while all of that is unchanged.
//
// A module is split into parts by name: functions, methods, imports, and constants whose initializer only builds a
// value. A part counts when it ran, was read, or is mentioned by a part that counts. Everything else in the module runs
// on load and always counts. When in doubt, a part counts.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Vitest's own Vite: the same parser and the same TypeScript transform as the code under test.
const vitest = realpathSync(fileURLToPath(new URL("../node_modules/vitest", import.meta.url)));
const { parseSync, transformWithOxc } = await import(join(vitest, "../vite/dist/node/index.js"));

export const digestOf = (text) => createHash("sha256").update(text).digest("base64url").slice(0, 22);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const GLOBALS = new Set(Object.getOwnPropertyNames(globalThis));
/** Methods the language calls by itself: nobody has to mention them. */
const IMPLICIT = new Set(["then", "toJSON", "toString", "valueOf", "toLocaleString"]);
const wordsIn = (text) => new Set(text.match(/[\w$]+/g) ?? []);

/** Every function of `code` in source order, with the index of the function around it (-1: none). */
export function functionsOf(code) {
  const { program, errors } = parseSync("module.js", code);
  if (errors.length > 0) throw new Error("cannot parse");
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node.type !== "string") return;
    if (FUNCTIONS.has(node.type) && node.body)
      found.push({
        start: node.start,
        end: node.end,
        cut: node.id ? node.id.end : node.start,
        name: node.id?.name,
        parent: -1,
      });
    for (const key in node) if (key !== "type") walk(node[key]);
  };
  walk(program.body);
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const open = [];
  found.forEach((f, i) => {
    while (open.length > 0 && found[open.at(-1)].end <= f.start) open.pop();
    f.parent = open.at(-1) ?? -1;
    open.push(i);
  });
  return found;
}

/** Whether evaluating this expression only builds a value (`builders`: names whose methods do, like zod's `z`). */
function onlyBuilds(node, builders) {
  const ok = (n) => onlyBuilds(n, builders);
  const arg = (n) => ok(n.type === "SpreadElement" ? n.argument : n);
  switch (node.type) {
    case "Literal":
    case "Identifier":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    case "TemplateLiteral":
      return node.expressions.every(ok);
    case "UnaryExpression":
      return node.operator !== "delete" && ok(node.argument);
    case "BinaryExpression":
    case "LogicalExpression":
      return ok(node.left) && ok(node.right);
    case "ArrayExpression":
      return node.elements.every((e) => e === null || arg(e));
    case "ObjectExpression":
      return node.properties.every((p) =>
        p.type === "SpreadElement"
          ? ok(p.argument)
          : p.kind === "init" && (!p.computed || ok(p.key)) && ok(p.value),
      );
    case "MemberExpression":
      return !node.computed && (isBuilder(node, builders) || plainPath(node));
    case "CallExpression":
      return (isFreeze(node.callee) || isBuilder(node.callee, builders)) && node.arguments.every(arg);
    case "NewExpression":
      return ["Set", "Map"].includes(node.callee.name) && node.arguments.every(arg);
    default:
      return false;
  }
}
const isFreeze = (n) =>
  n.type === "MemberExpression" && n.object.name === "Object" && n.property.name === "freeze";
const plainPath = (n) =>
  n.type === "Identifier" || (n.type === "MemberExpression" && !n.computed && plainPath(n.object));
function isBuilder(node, builders) {
  if (node.type === "Identifier") return builders.has(node.name);
  if (node.type === "MemberExpression") return !node.computed && isBuilder(node.object, builders);
  return node.type === "CallExpression" && onlyBuilds(node, builders) && isBuilder(node.callee, builders);
}

const declarationOf = (statement) =>
  statement.type === "ExportNamedDeclaration" && statement.declaration ? statement.declaration : statement;

/** `Class.method` names that only their own class can call (TypeScript's `private`). */
function privateMethods(file, source) {
  const names = new Set();
  for (const statement of parseSync(file, source).program.body) {
    const d = declarationOf(statement);
    if (d.type !== "ClassDeclaration" || !d.id) continue;
    for (const m of d.body.body)
      if (
        m.type === "MethodDefinition" &&
        (m.accessibility === "private" || m.key.type === "PrivateIdentifier")
      )
        names.add(`${d.id.name}.${m.key.name}`);
  }
  return names;
}

/** Table definitions of `packages/db`: building them does nothing else, and each counts with its table in the database. */
export const definesTables = (file) => file.startsWith("packages/db/src/schema/");

/** `app.projects` for `appSchema.table("projects", …)`. */
function tableOf(init) {
  const { callee, arguments: args } = init ?? {};
  if (
    init?.type !== "CallExpression" ||
    callee.type !== "MemberExpression" ||
    callee.property.name !== "table"
  )
    return;
  const schema = /^(\w+)Schema$/.exec(callee.object.name ?? "")?.[1];
  return schema && typeof args[0]?.value === "string" ? `${schema}.${args[0].value}` : undefined;
}

/** Where a table definition has its columns, and in them each `enum` a column admits. */
function columnsOf(init) {
  const enums = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "Property" && node.key.name === "enum") enums.push([node.start, node.end, "enum"]);
    else for (const key in node) walk(node[key]);
  };
  walk(init.arguments[1]);
  return { start: init.start, end: init.arguments[1]?.end ?? init.end, enums };
}

/** The named parts of a compiled module: `{ name, start, end, text? }`, a method with `method`. */
function partsOf(program, privates, tables) {
  const parts = [];
  const methods = new Set();
  const imports = new Set();
  const builders = new Set();
  const kept = [];
  for (const st of program.body) {
    const d = declarationOf(st);
    const whole = { start: st.start, end: st.end };
    if (st.source) imports.add(st.source.value);
    if (st.type === "ImportDeclaration") {
      if (st.specifiers.length === 0) continue; // imported for its effects: runs on load
      parts.push({ ...whole, name: null });
      for (const s of st.specifiers) {
        const imported = s.type === "ImportSpecifier" ? (s.imported.name ?? s.imported.value) : s.type;
        parts.push({ name: s.local.name, text: `${st.source.value}#${imported}` });
        if (st.source.value === "zod" && imported === "z") builders.add(s.local.name);
      }
    } else if (st.type === "ExportAllDeclaration" && !st.exported) {
      parts.push({ ...whole, name: null }); // what is read through it is recorded in the module that has it
    } else if (st.type === "ExportNamedDeclaration" && !st.declaration) {
      parts.push({ ...whole, name: null });
      for (const s of st.specifiers) {
        const local = s.local.name ?? s.local.value;
        const name = s.exported.name ?? s.exported.value;
        parts.push({ name: `export ${name}`, reads: name, text: `${st.source?.value ?? ""}#${local}` });
      }
    } else if (d.type === "FunctionDeclaration" && !GLOBALS.has(d.id.name)) {
      parts.push({ ...whole, name: d.id.name, reads: st === d ? undefined : d.id.name });
    } else if (d.type === "VariableDeclaration" && d.kind === "const" && d.declarations.length === 1) {
      const { id, init } = d.declarations[0];
      if (id.type !== "Identifier" || GLOBALS.has(id.name) || !(tables || onlyBuilds(init, builders)))
        continue;
      if (isBuilder(init, builders)) builders.add(id.name);
      const table = tables ? tableOf(init) : undefined;
      parts.push({ ...whole, name: id.name, reads: st === d ? undefined : id.name, table, init });
    } else if (d.type === "ClassDeclaration" && d.id) {
      for (const m of d.body.body) {
        if (m.type !== "MethodDefinition" || m.kind === "constructor" || m.computed) continue;
        const name = `${d.id.name}.${m.static ? "static " : ""}${m.kind} ${m.key.name}`;
        parts.push({ start: m.start, end: m.end, name, method: true });
        if (d.superClass || IMPLICIT.has(m.key.name)) kept.push(name);
        else if (!privates.has(`${d.id.name}.${m.key.name}`)) methods.add(m.key.name);
      }
    }
  }
  return { parts, imports: [...imports].sort(), methods: [...methods].sort(), kept: kept.sort() };
}

/** Splits one TypeScript module into the parts `usedFacts` weighs. Throws when it cannot. */
export async function analyzeModule(file, source) {
  let { code } = await transformWithOxc(source, file, { sourcemap: false });
  for (const c of [...parseSync("module.js", code).comments].reverse())
    code = code.slice(0, c.start) + code.slice(c.end);
  const { program } = parseSync("module.js", code);
  const { parts, imports, methods, kept } = partsOf(
    program,
    privateMethods(file, source),
    definesTables(file),
  );
  const spans = parts.filter((p) => p.end !== undefined);
  const fns = functionsOf(code);
  const inside = new Map([[-1, []]]);
  fns.forEach((f, i) => {
    inside.set(i, []);
    inside.get(f.parent).push(i);
  });

  /** `code` from `start` to `end`, each nested function reduced to a mark and each cut-out left out. */
  const text = (start, end, cuts) => {
    let out = "";
    let at = start;
    for (const [from, to, mark] of cuts.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
      if (from < at) continue;
      out += code.slice(at, from) + mark;
      at = to;
    }
    return (out + code.slice(at, end)).replace(/\s+/g, " ").trim();
  };
  const marks = (list) => list.map((i) => [fns[i].cut, fns[i].end, "ƒ"]);
  const partOf = (f) => spans.find((p) => f.start >= p.start && f.end <= p.end);
  const topLevel = inside.get(-1);
  const loose = topLevel.filter((i) => !partOf(fns[i]));

  // A nested function is named by its place in the one around it: if that place moves, the text around it changed too.
  const keys = [];
  fns.forEach((f, i) => {
    if (f.parent >= 0) {
      keys[i] = `${keys[f.parent]}/${inside.get(f.parent).indexOf(i)}`;
      return;
    }
    const part = partOf(f);
    const siblings = part ? topLevel.filter((k) => partOf(fns[k]) === part) : loose;
    keys[i] = `${part?.name ?? ""}/${siblings.indexOf(i)}`;
  });
  const columnTexts = ({ start, end, enums }) => ({
    whole: text(start, end, []),
    withoutEnums: text(start, end, enums),
  });
  const functions = new Map(fns.map((f, i) => [keys[i], text(f.cut, f.end, marks(inside.get(i)))]));
  const named = parts
    .filter((p) => p.name !== null)
    .map((p) => ({
      name: p.name,
      method: p.method === true,
      reads: p.reads,
      table: p.table,
      columns: p.table ? columnTexts(columnsOf(p.init)) : undefined,
      text: p.text ?? text(p.start, p.end, marks(topLevel.filter((i) => partOf(fns[i]) === p))),
    }));
  const onLoad = text(0, code.length, [...spans.map((p) => [p.start, p.end, " "]), ...marks(loose)]);
  return {
    keys,
    names: fns.map((f) => f.name),
    functions,
    named,
    imports,
    methods,
    onLoad: [onLoad, ...kept].join("\n"),
    /** Loading it does nothing but define things. */
    inert: /^[\s;]*$/.test(onLoad),
    words: new Map(),
  };
}

/** What a test that ran the functions `ran` and read the exports `reads` of this module rests on. */
export function usedFacts(module, { ran, reads }) {
  const facts = [`load ${module.onLoad}`];
  const words = new Set();
  const live = [];
  const count = (id, text) => {
    if (!module.words.has(id)) module.words.set(id, wordsIn(text));
    live.push(module.words.get(id));
    for (const w of module.words.get(id)) words.add(w);
  };
  count("load", module.onLoad);
  const tables = new Set(module.named.filter((p) => p.table).map((p) => p.name));
  const partOf = (key) => key.slice(0, key.indexOf("/"));
  for (const key of ran.filter((k) => !tables.has(partOf(k)))) {
    const text = module.functions.get(key);
    facts.push(`ran ${key} ${text ?? "is gone"}`);
    if (text !== undefined) count(`f ${key}`, text);
  }
  const ranParts = new Set(ran.map(partOf));
  const read = new Set(reads);
  const rest = new Set(module.named.filter((p) => !p.table));
  for (let grew = true; grew; ) {
    grew = false;
    for (const part of rest) {
      const counts =
        ranParts.has(part.name) ||
        read.has(part.reads) ||
        (!part.method && live.some((w) => w.has(part.name)));
      if (!counts) continue;
      rest.delete(part);
      facts.push(`part ${part.name} ${part.text}`);
      count(`p ${part.name}`, part.text);
      grew = true;
    }
  }
  return { digest: digestOf(facts.sort().join("\0")), words };
}

/**
 * Digest of each table a module of `packages/db/src/schema/` defines, by its name in the database: its name and columns,
 * with the helpers they use. Indexes and constraints, and the values a text column admits, are only there for the
 * migrations and the types; `enums` counts those values too, for code that reads them (`enumValues`).
 */
export function tableDigests(module, { enums = false } = {}) {
  const digests = new Map();
  for (const { name, table, columns } of module.named) {
    if (!table) continue;
    // As if it were an ordinary part that was read. Tables it refers to count by themselves.
    const text = enums ? columns.whole : columns.withoutEnums;
    const named = module.named.map((p) => (p.name === name ? { name, reads: name, text } : p));
    const { digest } = usedFacts({ ...module, named, words: new Map() }, { ran: [], reads: [name] });
    digests.set(table, digestOf(`${digests.get(table) ?? ""}${digest}`));
  }
  return digests;
}

const EXPORT_GETTER = /__vite_ssr_exportName__\("([^"]+)", $/;

/** The functions of a script as Vite compiled it for the test, without the getters it adds for exports. */
export function readScript(script) {
  const offset = script.indexOf("=>{{") + 4;
  const code = script.slice(offset, script.lastIndexOf("}}"));
  const byEnd = new Map();
  const names = [];
  for (const f of functionsOf(code)) {
    const getter = EXPORT_GETTER.exec(code.slice(Math.max(0, f.start - 200), f.start))?.[1];
    const entry = { start: f.start, getter, index: getter === undefined ? names.push(f.name) - 1 : -1 };
    if (!byEnd.has(f.end)) byEnd.set(f.end, []);
    byEnd.get(f.end).push(entry);
  }
  return { offset, length: code.length, names, byEnd };
}

/**
 * What V8 says ran (`start:end` offsets in the script), as function keys and exports read of `module`; null when the
 * script does not match the module one to one.
 */
export function mapRan(script, module, ranges) {
  if (script.names.length !== module.names.length || script.names.some((n, i) => n !== module.names[i]))
    return null;
  const ran = new Set();
  const reads = new Set();
  for (const range of ranges) {
    const [start, end] = range.split(":").map((n) => Number(n) - script.offset);
    if (start < 0 || end > script.length) continue; // the wrapper around the module
    // V8 may start a function at its name, `async` or parameters; its end is exact, and the nearest start decides.
    const [best] = (script.byEnd.get(end) ?? []).toSorted(
      (a, b) => Math.abs(a.start - start) - Math.abs(b.start - start),
    );
    if (!best) return null;
    if (best.getter === undefined) ran.add(module.keys[best.index]);
    else reads.add(best.getter);
  }
  return { ran: [...ran].sort(), reads: [...reads].sort() };
}
