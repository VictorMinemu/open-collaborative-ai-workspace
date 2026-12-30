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
          note: z.string().max(200).optional(),
        }),
      )
      .max(100),
    selected: z
      .array(
        z.strictObject({
          key: ApiOperation.shape.key,
          tool: z.object({ name: z.string() }).catchall(z.unknown()),
        }),
      )
      .min(1)
      .max(limits.include),
    dropped,
    total: z.int().min(1),
    needs,
  }),
  z.strictObject({ status: z.literal("nothing"), dropped, needs }),
]);
type Refusal = Extract<AgentChannelApiDraftResponse, { status: "refused" }>;
export const draftRefusal = (code: ApiDraftRefusal): Refusal => ({
  status: "refused",
  code,
  sentence: API_DRAFT_REFUSAL_SENTENCES[code],
});
type Selection = Omit<Extract<ApiDraftSource, { mode: "include" }>, "mode" | "kind" | "url"> & {
  specUrl: string;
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
        ...selection,
        files: [...files].map(([url, file]) => ({ url, size: file.byteLength })),
        maxBytes: limits.specBytes,
        indexRows: limits.indexRows,
        indexBytes: limits.indexBytes,
        indexAreas: limits.areas,
        answerBytes: OPENAPI_PARSE_CAPS.answerBytes,
        maxTools: limits.include,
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

/** What the version gate would refuse in this one action: it would take the rest with it. */
const isUnsafe = (auth: ApiAuth, baseUrl: string, tool: ApiTool) => {
  const alone = { format: API_CONNECTOR_FORMAT, name: "x", baseUrl, auth, tools: [tool] };
  return scanApiConnectorDefinition({ ...alone, fixedHeaders: [], fixedQuery: [] }).some(
    (f) => f.tool === 0 && f.severity === "block",
  );
};

/**
 * The connection a document gives (ADR-0194). Each operation stands or falls alone: what this workspace cannot run is
 * left out and named, so the agent and the person know the connection is not the whole service.
 */
export async function openApiCandidate(bytes: Uint8Array, options: Selection, more?: MoreFiles) {
  const { include, areas, exclude, specUrl, names, descriptions, keyCheck, title, baseUrl, headers } =
    options;
  const given = options.auth === undefined ? null : ApiAuth.safeParse(options.auth);
  if (given && !given.success)
    return { ...draftRefusal("api_definition_invalid"), issues: issuesOf(given.error, "auth") };
  const asked = {
    specUrl,
    include,
    areas,
    exclude,
    baseUrl,
    headers: Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    authHeader: given?.data.kind === "api_key_header" ? given.data.header.toLowerCase() : undefined,
  };
  const result = await readWithFiles(bytes, asked, more);
  if (result.status === "refused") return result;
  if (result.status === "nothing")
    return { ...draftRefusal("spec_invalid"), dropped: result.dropped.slice(0, limits.droppedListed) };
  if (result.status !== "candidate") return draftRefusal("spec_invalid");

  const left: ApiDropped[] = [...result.dropped];
  const drop = (key: string, reason: ApiDropReason) => left.push({ key, reason });
  let selected = result.selected;
  let auth = given?.data ?? null;
  let signIns: ApiSignIn[] = [];
  if (!auth) {
    // The first sign-in of the document the contract accepts: a document often names several.
    const choices = result.auths.flatMap(({ covered, auth, note }) => {
      const { data } = ApiAuth.safeParse(auth);
      return data ? [{ covered: new Set(covered), auth: data, note }] : [];
    });
    const [usable] = choices;
    if (!usable) return draftRefusal("unsupported_auth");
    auth = usable.auth;
    signIns = choices.slice(0, limits.signIns).map((c) => ({
      kind: c.auth.kind,
      ...(c.auth.kind === "api_key_header" ? { name: c.auth.header } : {}),
      ...(c.auth.kind === "api_key_query" ? { name: c.auth.param } : {}),
      ...(c.note ? { note: c.note } : {}),
      ...(c === usable ? { used: true as const } : {}),
    }));
    for (const [at, row] of selected.entries()) if (!usable.covered.has(at)) drop(row.key, "other_sign_in");
    selected = selected.filter((_, at) => usable.covered.has(at));
  }
  let tools: ApiTool[] = [];
  const keys: string[] = [];
  for (const { key, tool } of selected) {
    const draft = {
      ...tool,
      name: names?.[key] ?? tool.name,
      ...(descriptions?.[key] !== undefined ? { description: descriptions[key] } : {}),
    };
    // Documentation often shows a call with a key in it. Such wording is shortened, then left out; the action stays.
    const wordless = { ...Object(bare(draft)), description: draft.name };
    const fits = [draft, relaxed(draft), wordless].flatMap((v) => ApiTool.safeParse(v).data ?? []);
    const { baseUrl } = result;
    const safe = fits.find((v) => !isUnsafe(auth, baseUrl, v));
    if (safe) {
      tools.push(safe);
      keys.push(key);
    } else if (fits.length > 0) {
      drop(key, "unsafe_text");
    } else {
      const error = ApiTool.safeParse(draft).error;
      // The agent's own wording is its to correct; the document's shape is not.
      if (error && (names?.[key] ?? descriptions?.[key]) !== undefined && ApiTool.safeParse(tool).success)
        return { ...draftRefusal("api_definition_invalid"), issues: issuesOf(error, key) };
      drop(key, error?.issues.some((e) => e.message === "too_large") ? "too_large" : "schema_unsupported");
    }
  }
  if (!tools.length) return { ...draftRefusal("spec_invalid"), dropped: left.slice(0, limits.droppedListed) };
  // The whole must fit the stored version (jsonb adds spaces): first shorter wording, then fewer actions, each named.
  const room = API_CONNECTOR_LIMITS.definitionBytes * 0.85;
  for (const words of [160, 60, 0])
    if (jsonBytes(tools) > room)
      tools = tools.map((tool) => {
        const short = { ...Object(relaxed(tool, words)), description: tool.description.slice(0, 160) };
        return ApiTool.safeParse(short).data ?? tool;
      });
  while (tools.length > 1 && jsonBytes(tools) > room) {
    tools.pop();
    drop(keys.pop() ?? "", "too_large");
  }
  const check = keyCheck === undefined ? undefined : tools[keys.indexOf(keyCheck)]?.name;
  const parsed = ApiConnectorDefinition.safeParse({
    format: API_CONNECTOR_FORMAT,
    name: title ?? result.name,
    baseUrl: result.baseUrl,
    auth,
    tools,
    ...(keyCheck !== undefined ? { keyCheck: check ?? "" } : {}),
  });
  if (!parsed.success) return { ...draftRefusal("api_definition_invalid"), issues: issuesOf(parsed.error) };
  return {
    status: "candidate" as const,
    definition: parsed.data,
    dropped: left,
    total: result.total,
    // The document's choices, when the agent named none: it knows which key the person has.
    signIns,
  };
}
