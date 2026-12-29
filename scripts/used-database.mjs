// Which parts of the database a test used, for `pnpm verify`: a migration then reruns only the tests it concerns.
//
// `readDatabase` reads every definition of a migrated database. `restsOn` turns what PostgreSQL saw a test do
// (`vitest/used-database-recorder.mjs`) into the tables and functions its pass rests on, and `changesBetween` and
// `stillHolds` tell whether another database is the same to that test. When in doubt, it is not.
import { createHash } from "node:crypto";

const digestOf = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 16);
const OWN = "n.nspname !~ '^pg_' and n.nspname <> 'information_schema'";
const NOT_EXTENSION = (oid, catalog) =>
  `not exists (select from pg_depend x where x.classid = '${catalog}'::regclass and x.objid = ${oid} and x.deptype = 'e')`;

const RELATIONS = `
  select n.nspname || '.' || c.relname as name, c.relkind as kind, c.relacl::text as acl,
    pg_get_userbyid(c.relowner) as owner, c.reloptions::text as options,
    c.relrowsecurity as rls, c.relforcerowsecurity as force_rls, c.relpersistence as persistence,
    case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid) when c.relkind = 'p' then pg_get_partkeydef(c.oid) end as def,
    pg_get_expr(c.relpartbound, c.oid) as bound,
    (select jsonb_agg(inhparent::regclass::text order by inhseqno) from pg_inherits where inhrelid = c.oid) as parents,
    (select jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
        'acl', a.attacl::text, 'collation', a.attcollation::regcollation::text, 'required', a.attnotnull, 'identity', a.attidentity, 'generated', a.attgenerated,
        'default', (select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d where d.adrelid = a.attrelid and d.adnum = a.attnum))
        order by a.attnum) from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
    (select jsonb_agg(conname || ' ' || pg_get_constraintdef(oid) order by conname) from pg_constraint
      where conrelid = c.oid and contype <> 'f') as constraints,
    (select jsonb_agg(conname || ' ' || pg_get_constraintdef(oid) order by conname) from pg_constraint
      where conrelid = c.oid and contype = 'f') as foreign_keys,
    (select jsonb_agg(jsonb_build_object('def', pg_get_indexdef(i.indexrelid), 'valid', i.indisvalid,
        'neutral', not i.indisunique and i.indexprs is null and am.amname in ('btree', 'gin', 'gist', 'brin', 'hash'))
        order by i.indexrelid::regclass::text) from pg_index i join pg_class ic on ic.oid = i.indexrelid
        join pg_am am on am.oid = ic.relam where i.indrelid = c.oid) as indexes,
    (select jsonb_agg(pg_get_triggerdef(oid) || ' ' || tgenabled::text order by tgname) from pg_trigger
      where tgrelid = c.oid and not tgisinternal) as triggers,
    (select jsonb_agg(jsonb_build_array(polname, polcmd, polpermissive,
        (select jsonb_agg(case r when 0 then 'public' else pg_get_userbyid(r) end) from unnest(polroles) r),
        pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)) order by polname) from pg_policy
      where polrelid = c.oid) as policies,
    (select jsonb_agg(pg_get_ruledef(oid) order by rulename) from pg_rewrite
      where ev_class = c.oid and rulename <> '_RETURN') as rules,
    (select jsonb_agg(jsonb_build_array(s.seqtypid::regtype::text, s.seqstart, s.seqincrement, s.seqmin, s.seqmax,
        s.seqcache, s.seqcycle, sc.relacl::text) order by sc.relname) from pg_sequence s join pg_class sc on sc.oid = s.seqrelid
      where s.seqrelid = c.oid or exists (select from pg_depend d where d.objid = s.seqrelid and d.refobjid = c.oid
        and d.classid = 'pg_class'::regclass and d.deptype in ('a', 'i'))) as sequences
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where ${OWN} and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and ${NOT_EXTENSION("c.oid", "pg_class")}
  order by 1`;

const FUNCTIONS = `
  select n.nspname || '.' || p.proname as name, l.lanname as language, p.prosecdef as definer, p.proconfig as config,
    p.proacl::text as acl, pg_get_userbyid(p.proowner) as owner,
    case when p.prokind = 'a' then p.oid::regprocedure::text else pg_get_functiondef(p.oid) end as def
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
  where ${OWN} and ${NOT_EXTENSION("p.oid", "pg_proc")}
  order by 1, p.oid::regprocedure::text`;

/** What no statement names: a change here concerns every test. */
const EVERYWHERE = `
  select jsonb_build_object(
    'roles', (select jsonb_agg(jsonb_build_array(rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin,
        rolreplication, rolbypassrls, rolconnlimit) order by rolname) from pg_roles where rolname !~ '^pg_'),
    'members', (select jsonb_agg(jsonb_build_array(roleid::regrole::text, member::regrole::text, admin_option,
        inherit_option, set_option) order by roleid::regrole::text, member::regrole::text) from pg_auth_members
        where member::regrole::text !~ '^pg_'),
    'settings', (select jsonb_agg(jsonb_build_array(setrole::regrole::text, setconfig) order by setrole::regrole::text)
        from pg_db_role_setting where setdatabase in (0, (select oid from pg_database where datname = current_database()))),
    'schemas', (select jsonb_agg(jsonb_build_array(n.nspname, n.nspacl::text) order by n.nspname) from pg_namespace n where ${OWN}),
    'extensions', (select jsonb_agg(jsonb_build_array(extname, extversion, extnamespace::regnamespace::text) order by extname) from pg_extension),
    'defaults', (select jsonb_agg(jsonb_build_array(defaclrole::regrole::text, defaclnamespace::regnamespace::text, defaclobjtype, defaclacl::text)
        order by defaclrole::regrole::text, defaclobjtype) from pg_default_acl),
    'types', (select jsonb_agg(jsonb_build_array(t.oid::regtype::text, t.typtype, t.typnotnull, t.typdefault, t.typacl::text,
        format_type(t.typbasetype, t.typtypmod),
        (select jsonb_agg(enumlabel order by enumsortorder) from pg_enum where enumtypid = t.oid),
        (select jsonb_agg(conname || ' ' || pg_get_constraintdef(oid) order by conname) from pg_constraint where contypid = t.oid),
        (select jsonb_agg(attname || ' ' || format_type(atttypid, atttypmod) order by attnum) from pg_attribute
          where attrelid = t.typrelid and attnum > 0)) order by t.oid::regtype::text)
        from pg_type t join pg_namespace n on n.oid = t.typnamespace left join pg_class c on c.oid = t.typrelid
        where ${OWN} and t.typcategory <> 'A' and (c.oid is null or c.relkind = 'c') and ${NOT_EXTENSION("t.oid", "pg_type")}),
    'operators', (select jsonb_agg(oid::regoperator::text || ' ' || oprcode::text order by oid::regoperator::text)
        from pg_operator where oid >= 16384 and ${NOT_EXTENSION("pg_operator.oid", "pg_operator")}),
    'casts', (select jsonb_agg(castsource::regtype::text || ' ' || casttarget::regtype::text || ' ' || castcontext::text
        order by castsource::regtype::text, casttarget::regtype::text) from pg_cast where oid >= 16384 and ${NOT_EXTENSION("pg_cast.oid", "pg_cast")}),
    'event triggers', (select jsonb_agg(jsonb_build_array(evtname, evtevent, evtfoid::regproc::text, evtenabled) order by evtname) from pg_event_trigger)
  ) as everywhere`;

/** Every definition of a freshly migrated database. `client`: a superuser connection to it (`pg`). */
export async function readDatabase(client) {
  const rows = async (sql, values) => (await client.query(sql, values)).rows;
  const relations = await rows(RELATIONS);
  const functions = await rows(FUNCTIONS);
  const [{ everywhere }] = await rows(EVERYWHERE);
  // Rows a migration put there. Ids and times differ in every database; the log of migrations changes with each one,
  // and only says what the rest of this already does.
  for (const table of relations.filter((r) => "rp".includes(r.kind) && !r.name.startsWith("drizzle."))) {
    const id = table.name.split(".").map((part) => client.escapeIdentifier(part));
    const fixed = table.columns
      .filter((c) => !/^(?:uuid|timestamp|date|time)/.test(c.type))
      .map((c) => c.name);
    const [{ content }] = await rows(
      `select jsonb_agg(row order by row::text) as content from (
         select (select coalesce(jsonb_object_agg(key, value), '{}') from jsonb_each(to_jsonb(t))
           where key = any($1::text[])) as row
         from ${id.join(".")} t limit 5000) as all_rows`,
      [fixed],
    );
    table.content = content;
  }
  return { relations, functions, everywhere };
}

/** Only whole comment lines: `--` elsewhere may be inside a string. */
const withoutComments = (sql) => sql.replace(/^\s*--.*$/gm, "");

/** Every `a.b` of a statement, quoted or not. */
export function dottedNames(sql) {
  const found = new Set();
  for (const [, a, b] of sql.matchAll(/(?<![\w$])"?([\w$]+)"?\s*\.\s*(?="?([\w$]+))/g))
    found.add(`${a}.${b}`);
  return found;
}

/** PostgreSQL's own statements for foreign keys. They look for rows; only somebody else's statement puts them there. */
export const isForeignKeyCheck = (sql) =>
  /^(?:SELECT \S+ FROM ONLY|DELETE FROM ONLY|UPDATE ONLY) [\s\S]* OPERATOR\(pg_catalog\.=\) /.test(sql);

/** Statements that read definitions, or how PostgreSQL would run something: any change could show in them. */
export const readsDefinitions = (sql) =>
  /\b(?:information_schema|to_reg[a-z]+|reg(?:class|type|proc|procedure|oper|operator|namespace|role)|has_[a-z]+_privilege|pg_get_[a-z]+|pg_(?:class|attribute|attrdef|proc|policy|policies|constraint|index|indexes|trigger|tables|views|matviews|type|enum|depend|description|sequences?|namespace|inherits|rewrite|extension)|explain)\b/i.test(
    sql,
  ) && !/^SELECT to_regclass\(\$\d\) as name$/.test(sql.trim()); // pg-boss: is it installed?

/** `search_path` lets a statement name a table without its schema, which `dottedNames` would miss. */
export const setsSearchPath = (sql) =>
  /\bsearch_path\b/i.test(sql) && !/^\s*create\s+(?:or\s+replace\s+)?(?:function|procedure)\b/i.test(sql);

/** What one test did in its databases, as the recorder gathers it. */
export const emptyUse = () => ({
  named: new Set(),
  checked: new Set(),
  failed: new Set(),
  called: new Set(),
  touched: new Set(),
  definitions: false,
});
const NAMES = ["named", "checked", "failed", "called", "touched"];

export const plainUse = (use) => ({
  ...Object.fromEntries(NAMES.map((k) => [k, [...use[k]].sort()])),
  definitions: use.definitions,
});

export function mergeUses(uses) {
  const all = emptyUse();
  for (const use of uses) {
    for (const k of NAMES) for (const name of use[k]) all[k].add(name);
    all.definitions ||= use.definitions;
  }
  return plainUse(all);
}

/** The definitions of one database, ready for `restsOn`. */
export function indexDatabase({ relations, functions }) {
  const objects = new Map();
  for (const r of relations) {
    const own = JSON.stringify([r.def, r.policies, r.rules, r.columns?.map((c) => c.default), r.constraints]);
    objects.set(r.name, {
      own: dottedNames(unescape(own)),
      triggers: dottedNames(unescape(JSON.stringify(r.triggers))),
    });
  }
  const bare = new Map();
  for (const name of [...objects.keys(), ...functions.map((f) => f.name)]) {
    const short = name.slice(name.indexOf(".") + 1);
    if (!bare.has(short)) bare.set(short, new Set());
    bare.get(short).add(name);
  }
  for (const f of functions) {
    const def = withoutComments(f.def);
    const path = (f.config ?? []).find((c) => c.startsWith("search_path=")) ?? "";
    const shortNames = path
      .slice("search_path=".length)
      .split(",")
      .some((s) => s.trim() && !/^"?(?:pg_catalog|pg_temp|\$user|public|)"?$/.test(s.trim()));
    const body = dottedNames(def);
    if (shortNames)
      for (const word of new Set(def.match(/[\w$]+/g)))
        for (const name of bare.get(word) ?? []) body.add(name);
    const known = objects.get(f.name);
    objects.set(f.name, {
      function: true,
      body: new Set([...(known?.body ?? []), ...body]),
      // PostgreSQL reports what a function did, except: a simple SQL function merged into the statement that calls it, one
      // whose statements leave the schema out, and one that swallows an error.
      unseen:
        known?.unseen ||
        shortNames ||
        (f.language === "sql" && !f.definer && !f.config) ||
        /\bexception\s+when\b/i.test(def),
      swallows: known?.swallows || /\bexception\s+when\b/i.test(def),
    });
  }
  return objects;
}
const plainSql = (json) => (json ?? "").replaceAll('\\"', '"').replaceAll("\\n", "\n");

/** All that is reachable from `names`. `failed`: PostgreSQL reports nothing of what a failed statement did. */
function reach(objects, names, failed) {
  const live = new Set();
  const todo = [...names].filter((name) => objects.has(name)).map((name) => [name, failed]);
  const deep = new Set();
  while (todo.length > 0) {
    const [name, all] = todo.pop();
    if (deep.has(name) || (!all && live.has(name))) continue;
    live.add(name);
    if (all) deep.add(name);
    const o = objects.get(name);
    const next = o.function ? (all || o.unseen ? o.body : []) : all ? [...o.own, ...o.triggers] : o.own;
    for (const other of next) if (objects.has(other)) todo.push([other, all || o.swallows === true]);
  }
  return { live, deep };
}

/**
 * What a pass rests on. `used`: `{ named, checked, failed, called, touched, definitions }` as recorded: names in its
 * statements, in foreign key checks and in failed statements; functions that ran; tables read or written; whether it
 * read definitions.
 */
export function restsOn(objects, used) {
  const known = (names) => names.filter((name) => objects.has(name));
  const checked = new Set(known(used.checked));
  const direct = new Set([...known(used.named), ...known(used.called)]);
  // A table PostgreSQL touched for a statement that does not name it: through a policy, a view or a function's body.
  for (const table of known(used.touched)) if (!checked.has(table)) direct.add(table);
  const { live, deep } = reach(objects, direct, false);
  for (const table of known(used.touched)) if (live.has(table)) direct.add(table);
  const failed = reach(objects, used.failed, true).live;
  const full = new Set([
    ...direct,
    ...failed,
    ...deep,
    ...[...live].filter((name) => objects.get(name).function),
  ]);
  return {
    definitions: used.definitions,
    /** Any change counts. */
    full: [...full].sort(),
    /** Planned, but nothing of it ran: counts when it goes away or a column it had does. */
    planned: [...live].filter((name) => !full.has(name)).sort(),
    /** Only looked at for foreign keys: those count too. */
    checked: [...checked].filter((name) => !full.has(name)).sort(),
  };
}

/** The digests `changesBetween` compares. `tables`: digest of each table's definition in the code, by name. */
export function digestDatabase({ relations, functions, everywhere }, tables) {
  const objects = {};
  for (const { name, indexes, foreign_keys, columns, acl, ...rest } of relations) {
    const neutral = (indexes ?? []).filter((i) => i.neutral && i.valid);
    const others = (indexes ?? []).filter((i) => !neutral.includes(i));
    objects[name] = {
      all: digestOf([rest, acl, columns, foreign_keys, others, tables.get(name) ?? null]),
      /** What PostgreSQL's own statements for foreign keys meet, even in an empty table. */
      foreignKeys: digestOf([foreign_keys ?? null, rest.triggers ?? null]),
      access: digestOf([rest.kind, rest.owner, acl]),
      columns: Object.fromEntries(
        (columns ?? []).map((c) => [c.name, digestOf([c.type, c.acl, c.collation])]),
      ),
      indexes: digestOf(neutral),
    };
  }
  for (const f of functions) {
    const all = digestOf([objects[f.name]?.all ?? null, f]);
    objects[f.name] = { all };
  }
  return { everywhere: digestOf(everywhere), objects };
}

export function changesBetween(before, after) {
  const changed = new Set();
  const broken = new Set();
  const foreignKeys = new Set();
  let any = before.everywhere !== after.everywhere;
  for (const name in before.objects) {
    const a = before.objects[name];
    const b = after.objects[name];
    if (a.indexes !== b?.indexes) any = true;
    if (a.all === b?.all) continue;
    any = true;
    changed.add(name);
    if (a.foreignKeys !== b?.foreignKeys) foreignKeys.add(name);
    const lost = Object.entries(a.columns ?? {}).some(([column, digest]) => b?.columns?.[column] !== digest);
    if (!b || a.access !== b.access || lost) broken.add(name);
  }
  if (Object.keys(after.objects).some((name) => !(name in before.objects))) any = true;
  return { everywhere: before.everywhere !== after.everywhere, any, changed, broken, foreignKeys };
}

export function stillHolds(rests, changes) {
  if (changes.everywhere || (rests.definitions && changes.any)) return false;
  return !(
    rests.full.some((name) => changes.changed.has(name)) ||
    rests.planned.some((name) => changes.broken.has(name)) ||
    rests.checked.some((name) => changes.broken.has(name) || changes.foreignKeys.has(name))
  );
}
