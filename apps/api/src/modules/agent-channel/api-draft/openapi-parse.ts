import {
  AgentChannelApiDraftResponse,
  API_CONNECTOR_FORMAT,
  API_CONNECTOR_LIMITS,
  API_DRAFT_LIMITS,
  API_DRAFT_REFUSAL_SENTENCES,
  ApiArea,
  ApiAuth,
  ApiConnectorDefinition,
  type ApiDraftRefusal,
  type ApiDraftSource,
  ApiDropped,
  type ApiDropReason,
  ApiOperation,
  type ApiSignIn,
  ApiTool,
  jsonBytes,
  scanApiConnectorDefinition,
} from "@ocw/contracts";
import { z } from "zod";
import { createBoundedReader } from "../../../lib/bounded-child";

export const OPENAPI_PARSE_CAPS = {
  ms: 20000,
  heapMb: 256,
  rssMb: 512,
  addressSpaceMb: 4096,
  answerBytes: 2097152,
  concurrency: 1,
  queue: 4,
};
const reader = createBoundedReader({ ...OPENAPI_PARSE_CAPS, library: "yaml", guard: null });
const limits = API_DRAFT_LIMITS;
const dropped = z.array(ApiDropped).max(limits.include);
/** The files the chosen actions refer to and the child does not have: the parent decides which ones it fetches. */
const needs = z.array(z.string().max(2048)).max(500);
/** Actions of the document the connection it is added to has already. */
const already = z.int().nonnegative();
const answer = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("refused"),
    code: z.enum(["spec_invalid", "unsupported_spec", "address_unknown", "spec_too_large"]),
  }),
  z.strictObject({
    status: z.literal("index"),
    operations: z.array(ApiOperation).max(limits.indexRows),
    total: z.int().min(0),
    truncated: z.boolean(),
    areas: z.array(ApiArea).max(limits.areas).optional(),
  }),
  z.strictObject({
    status: z.literal("candidate"),
    baseUrl: z.string(),
    name: z.string(),
    auths: z
      .array(
        z.strictObject({
          auth: z.record(z.string(), z.unknown()),
          covered: z.array(z.int().nonnegative()),
          /** The permissions each of those actions needs, and the document's words for them. */
          asks: z.array(z.array(z.string())),
          scopeNotes: z.record(z.string(), z.string().max(200)),
          note: z.string().max(200).optional(),
        }),
      )
      .max(100),
    selected: z
      .array(
        z.strictObject({
          key: ApiOperation.shape.key,
          tool: z
            .object({
              name: z.string(),
              pathTemplate: z.string(),
              headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
            })
            .catchall(z.unknown()),
        }),
      )
      .min(1)
      .max(limits.include),
    dropped,
    total: z.int().min(1),
    needs,
    already,
  }),
  z.strictObject({ status: z.literal("nothing"), dropped, needs, already }),
]);
type Refusal = Extract<AgentChannelApiDraftResponse, { status: "refused" }>;
export const draftRefusal = (code: ApiDraftRefusal): Refusal => ({
  status: "refused",
  code,
  sentence: API_DRAFT_REFUSAL_SENTENCES[code],
});
type Selection = Omit<Extract<ApiDraftSource, { mode: "include" }>, "mode" | "kind" | "url" | "add"> & {
  specUrl: string;
  /** The connection these actions are added to. Nothing it has changes. */
  base?: ApiConnectorDefinition;
  /** The base is a draft nobody has signed in to yet: it may ask for the permissions of its new actions. */
  widen?: boolean;
};
/** Fetches files the document refers to. What cannot be had is not in the answer. */
export type MoreFiles = (urls: string[]) => Promise<ReadonlyMap<string, Uint8Array>>;
type Files = Map<string, Uint8Array>;

async function readOnce(
  bytes: Uint8Array,
  selection: Record<string, unknown> & { specUrl: string },
  files: Files = new Map(),
) {
  const input = files.size > 0 ? Buffer.concat([bytes, ...files.values()]) : bytes;
  if (input.byteLength > limits.specBytes) return draftRefusal("spec_too_large");
  const result = await reader({
    script: new URL("./openapi-worker.mjs", import.meta.url),
    input,
    answer,
    args: [
      JSON.stringify({
        files: [...files].map(([url, file]) => ({ url, size: file.byteLength })),
        maxBytes: limits.specBytes,
        indexRows: limits.indexRows,
        indexBytes: limits.indexBytes,
        indexAreas: limits.areas,
        answerBytes: OPENAPI_PARSE_CAPS.answerBytes,
        maxTools: limits.include,
        ...selection,
      }),
    ],
  });
  // The child stopped at its memory or its time: the document is not wrong, it is too much for one reading.
  if (!result.ok)
    return draftRefusal(
      result.code === "busy" ? "parser_busy" : result.code === "failed" ? "spec_invalid" : "spec_too_large",
    );
  return result.value.status === "refused" ? draftRefusal(result.value.code) : result.value;
}

/** A split document is read again with the files its chosen actions named, a bounded number of times. */
async function readWithFiles(
  bytes: Uint8Array,
  selection: Record<string, unknown> & { specUrl: string },
  more: MoreFiles | undefined,
) {
  const files: Files = new Map();
  const asked = new Set<string>();
  let room = limits.specBytes - bytes.byteLength;
  for (let round = 0; ; round++) {
    const result = await readOnce(bytes, selection, files);
    if (!more || round === limits.fileRounds || !("needs" in result)) return result;
    // Half of what is left each time: a file that holds actions asks for others in its turn.
    const left = Math.ceil((limits.files - asked.size) / 2);
    const urls = result.needs.filter((url) => !asked.has(url)).slice(0, left);
    if (urls.length === 0) return result;
    for (const url of urls) asked.add(url);
    const before = files.size;
    for (const [url, file] of await more(urls)) {
      if (file.byteLength > room) continue;
      room -= file.byteLength;
      files.set(url, file);
    }
    if (files.size === before) return result;
  }
}
export async function openApiIndex(
  bytes: Uint8Array,
  options: { specUrl: string; filter?: string; area?: string; after?: string },
) {
  const { specUrl, filter, area, after } = options;
  const result = await readOnce(bytes, { specUrl, filter, area, after });
  if (result.status === "refused") return result;
  return result.status === "index" && AgentChannelApiDraftResponse.safeParse(result).success
    ? result
    : draftRefusal("spec_invalid");
}
const issuesOf = (error: z.ZodError, at = "") =>
  error.issues
    .slice(0, 32)
    .map((e) => ({ path: [at, ...e.path].filter(String).join(".").slice(0, 512), code: e.message }));

/**
 * Without the checks the service makes itself, and with shorter wording: the action still works, so neither costs it.
 */
function relaxed(value: unknown, words = 160): unknown {
  if (Array.isArray(value)) return value.map((item) => relaxed(item, words));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      if (typeof item !== "string") return [[key, relaxed(item, words)]];
      if (key === "pattern" || (key === "description" && words === 0)) return [];
      return [[key, key === "description" ? item.slice(0, words) : item]];
    }),
  );
}

/** Without any wording of the document. */
function bare(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(bare);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      key === "description" && typeof item === "string" ? [] : [[key, bare(item)]],
    ),
  );
}

type Shell = Pick<ApiConnectorDefinition, "baseUrl" | "auth" | "fixedHeaders" | "fixedQuery">;
/** The connection with this action only: what is refused here would take every other action with it. */
const alone = (shell: Shell, tool: ApiTool) =>
  ApiConnectorDefinition.safeParse({ format: API_CONNECTOR_FORMAT, name: "x", ...shell, tools: [tool] }).data;
const isSafe = (definition: ApiConnectorDefinition) =>
  !scanApiConnectorDefinition(definition).some((f) => f.tool === 0 && f.severity === "block");

const pathOf = (url: string) => new URL(url).pathname.replace(/\/$/u, "");
/** The action's path from the connection's own address, or null when it answers somewhere else. */
function pathWithin(baseUrl: string, at: string, template: string): string | null {
  if (new URL(baseUrl).origin !== new URL(at).origin) return null;
  const prefix = pathOf(baseUrl);
  const whole = pathOf(at) + template;
  return whole.startsWith(`${prefix}/`) ? whole.slice(prefix.length) : null;
}

/** What a key is sent in. */
const keyPlace = (auth: ApiAuth) =>
  auth.kind === "api_key_header" ? auth.header : auth.kind === "api_key_query" ? auth.param : undefined;
const sameWay = (a: ApiAuth, b: ApiAuth) =>
  a.kind === b.kind && keyPlace(a)?.toLowerCase() === keyPlace(b)?.toLowerCase();

/** A name no other action has: a new action never takes the place of one that was there. */
function freeName(name: string, taken: Set<string>): string {
  let free = name;
  for (let i = 2; taken.has(free); i++) free = `${name.slice(0, 47 - String(i).length)}_${i}`;
  taken.add(free);
  return free;
}

/**
 * The connection a document gives (ADR-0194), or what it adds to one there is (ADR-0204). Each operation stands or
 * falls alone: what this workspace cannot run is left out and named, so the agent and the person know the connection is
 * not the whole service.
 */
export async function openApiCandidate(bytes: Uint8Array, options: Selection, more?: MoreFiles) {
  const {
    include,
    areas,
    exclude,
    specUrl,
    names,
    descriptions,
    keyCheck,
    title,
    baseUrl,
    headers,
    base,
    widen,
  } = options;
  const given = options.auth === undefined ? null : ApiAuth.safeParse(options.auth);
  if (given && !given.success)
    return { ...draftRefusal("api_definition_invalid"), issues: issuesOf(given.error, "auth") };
  const old = base?.tools ?? [];
  if (old.length >= limits.include) return draftRefusal("connection_full");
  // A connection keeps its key. What a document says about it only tells which actions need another one.
  let auth = base?.auth ?? given?.data ?? null;
  const asked = {
    specUrl,
    include,
    areas,
    exclude,
    baseUrl,
    headers: Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    authHeader: auth?.kind === "api_key_header" ? auth.header.toLowerCase() : undefined,
    held: auth?.kind === "oauth_company_app" ? auth.scopes : [],
    maxTools: limits.include - old.length,
    taken: old.map((tool) => tool.name),
    have:
      base &&
      old.map(
        (tool) => `${tool.method} ${new URL(base.baseUrl).origin}${pathOf(base.baseUrl)}${tool.pathTemplate}`,
      ),
  };
  const result = await readWithFiles(bytes, asked, more);
  if (result.status === "refused") return result;
  if (result.status === "nothing")
    return {
      ...draftRefusal(result.already > 0 ? "nothing_new" : "spec_invalid"),
      dropped: result.dropped.slice(0, limits.droppedListed),
    };
  if (result.status !== "candidate") return draftRefusal("spec_invalid");

  const left: ApiDropped[] = [...result.dropped];
  const drop = (key: string, reason: ApiDropReason) => left.push({ key, reason });
  let selected = result.selected;
  let signIns: ApiSignIn[] = [];
  /** The permissions each action needs, by its key. */
  let asks = new Map<string, string[]>();
  let words: Record<string, string> = {};
  if (!given) {
    const choices = result.auths.flatMap(({ covered, auth, note, asks, scopeNotes }) => {
      const { data } = ApiAuth.safeParse(auth);
      return data ? [{ covered: new Set(covered), auth: data, note, at: covered, asks, scopeNotes }] : [];
    });
    // The connection's own way in, else the first one the contract accepts: a document often names several.
    const usable = base ? choices.find((c) => sameWay(c.auth, base.auth)) : choices[0];
    auth ??= usable?.auth ?? null;
    signIns = choices.slice(0, limits.signIns).map((c) => {
      const name = keyPlace(c.auth);
      return {
        kind: c.auth.kind,
        ...(name ? { name } : {}),
        ...(c.note ? { note: c.note } : {}),
        ...(c === usable ? { used: true as const } : {}),
      };
    });
    if (usable) {
      words = usable.scopeNotes;
      asks = new Map(usable.at.map((at, i) => [selected[at]?.key ?? "", usable.asks[i] ?? []]));
      for (const [at, row] of selected.entries()) if (!usable.covered.has(at)) drop(row.key, "other_sign_in");
      selected = selected.filter((_, at) => usable.covered.has(at));
    }
  }
  if (!auth) return draftRefusal("unsupported_auth");
  // The agent's own choice of permissions stays as it is. The document only says what they are.
  if (given && auth.kind === "oauth_company_app") {
    const { tokenUrl } = auth;
    words = result.auths.find((c) => c.auth.tokenUrl === tokenUrl)?.scopeNotes ?? {};
  }
  const held = auth.kind === "oauth_company_app" ? auth.scopes : [];
  // The accounts of a saved connection have the permissions they were given, and one that names none has the service's.
  const fixed = !!base && (!widen || held.length === 0);
  const permissions = (keys: string[]) => [...new Set([...held, ...keys.flatMap((k) => asks.get(k) ?? [])])];
  const shell: Shell = base
    ? { baseUrl: base.baseUrl, auth, fixedHeaders: base.fixedHeaders, fixedQuery: base.fixedQuery }
    : { baseUrl: result.baseUrl, auth, fixedHeaders: [], fixedQuery: [] };

  const always = new Map(shell.fixedHeaders.map((h) => [h.name.toLowerCase(), h.value]));
  const taken = new Set(old.map((tool) => tool.name));
  let tools: ApiTool[] = [];
  const keys: string[] = [];
  let elsewhere = 0;
  for (const { key, tool } of selected) {
    const pathTemplate = base
      ? pathWithin(base.baseUrl, result.baseUrl, tool.pathTemplate)
      : tool.pathTemplate;
    if (pathTemplate === null) {
      elsewhere++;
      drop(key, "other_address");
      continue;
    }
    const wanted = asks.get(key) ?? [];
    if (fixed && held.length > 0 && wanted.some((scope) => !held.includes(scope))) {
      drop(key, "other_permission");
      continue;
    }
    if (!fixed && permissions([...keys, key]).length > API_CONNECTOR_LIMITS.scopes) {
      drop(key, "too_large");
      continue;
    }
    // What the connection always sends is not sent twice; an action that needs another value is not this connection's.
    const { headers: own = [], ...rest } = tool;
    if (own.some((h) => (always.get(h.name.toLowerCase()) ?? h.value) !== h.value)) {
      drop(key, "header_parameter");
      continue;
    }
    const sent = own.filter((h) => !always.has(h.name.toLowerCase()));
    const draft = {
      ...rest,
      ...(sent.length > 0 ? { headers: sent } : {}),
      pathTemplate,
      name: names?.[key] ?? tool.name,
      ...(descriptions?.[key] !== undefined ? { description: descriptions[key] } : {}),
    };
    // Documentation often shows a call with a key in it. Such wording is shortened, then left out; the action stays.
    const wordless = { ...Object(bare(draft)), description: draft.name };
    const fits = [draft, relaxed(draft), wordless].flatMap((v) => ApiTool.safeParse(v).data ?? []);
    const possible = fits.flatMap((v) => alone(shell, v) ?? []);
    const safe = possible.find(isSafe)?.tools[0];
    if (safe) {
      tools.push({ ...safe, name: freeName(safe.name, taken) });
      keys.push(key);
    } else if (possible.length > 0) {
      drop(key, "unsafe_text");
    } else {
      const error = ApiTool.safeParse(draft).error;
      // The agent's own wording is its to correct; the document's shape is not.
      if (error && (names?.[key] ?? descriptions?.[key]) !== undefined && ApiTool.safeParse(tool).success)
        return { ...draftRefusal("api_definition_invalid"), issues: issuesOf(error, key) };
      drop(key, error?.issues.some((e) => e.message === "too_large") ? "too_large" : "schema_unsupported");
    }
  }
  const nothing = (code: ApiDraftRefusal) => ({
    ...draftRefusal(code),
    dropped: left.slice(0, limits.droppedListed),
  });
  if (!tools.length) return nothing(elsewhere > 0 ? "other_service" : "spec_invalid");
  // The whole must fit the stored version (jsonb adds spaces): first shorter wording, then fewer actions, each named.
  // What the connection had is neither shortened nor left out.
  const room = API_CONNECTOR_LIMITS.definitionBytes * 0.85 - (old.length > 0 ? jsonBytes(old) : 0);
  for (const words of [160, 60, 0])
    if (jsonBytes(tools) > room)
      tools = tools.map((tool) => {
        const short = { ...Object(relaxed(tool, words)), description: tool.description.slice(0, 160) };
        return ApiTool.safeParse(short).data ?? tool;
      });
  while (tools.length > 0 && jsonBytes(tools) > room) {
    tools.pop();
    drop(keys.pop() ?? "", "too_large");
  }
  if (!tools.length) return nothing(base ? "connection_full" : "spec_too_large");
  // The read that tries the key is part of what the connection has: adding never puts another in its place.
  const asksCheck = keyCheck !== undefined && base?.keyCheck === undefined;
  const check = asksCheck ? tools[keys.indexOf(keyCheck)]?.name : undefined;
  // Only what the actions that stay need.
  const scopes = fixed ? held : permissions(keys);
  const parsed = ApiConnectorDefinition.safeParse({
    ...(base ?? { format: API_CONNECTOR_FORMAT, name: title ?? result.name, baseUrl: result.baseUrl }),
    auth: auth.kind === "oauth_company_app" ? { ...auth, scopes } : auth,
    tools: [...old, ...tools],
    ...(asksCheck ? { keyCheck: check ?? "" } : {}),
  });
  if (!parsed.success) return { ...draftRefusal("api_definition_invalid"), issues: issuesOf(parsed.error) };
  return {
    status: "candidate" as const,
    definition: parsed.data,
    dropped: left,
    total: result.total,
    // The document's choices, when the agent named none: it knows which key the person has.
    signIns,
    scopeNotes: Object.fromEntries(
      scopes.flatMap((s) => (Object.hasOwn(words, s) ? [[s, words[s] ?? ""]] : [])),
    ),
    added: tools.length,
    already: result.already,
  };
}
