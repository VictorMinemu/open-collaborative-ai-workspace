import {
  AgentChannelApiDraftResponse,
  API_CONNECTOR_FORMAT,
  API_DRAFT_LIMITS,
  API_DRAFT_REFUSAL_SENTENCES,
  ApiConnectorDefinition,
  type ApiDraftRefusal,
  type ApiDraftSource,
  ApiOperation,
} from "@ocw/contracts";
import { z } from "zod";
import { createBoundedReader } from "../../../lib/bounded-child";

export const OPENAPI_PARSE_CAPS = {
  ms: 20000,
  heapMb: 256,
  rssMb: 512,
  addressSpaceMb: 4096,
  answerBytes: 262144,
  concurrency: 1,
  queue: 4,
};
const reader = createBoundedReader({ ...OPENAPI_PARSE_CAPS, library: "yaml", guard: null });
const limits = API_DRAFT_LIMITS;
const dropped = z.strictObject({
  key: ApiOperation.shape.key,
  reason: z.enum(["external_ref", "ref_cycle", "schema_unsupported"]),
});
const answer = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("refused"),
    code: z.enum(["spec_invalid", "unsupported_spec", "unsupported_auth", "spec_too_large"]),
  }),
  z.strictObject({
    status: z.literal("index"),
    operations: z.array(ApiOperation).max(limits.indexRows),
    total: z.int().min(0).max(2000),
    truncated: z.boolean(),
  }),
  z.strictObject({
    status: z.literal("candidate"),
    baseUrl: z.string(),
    name: z.string(),
    auth: z.record(z.string(), z.unknown()),
    selected: z
      .array(
        z.strictObject({
          key: ApiOperation.shape.key,
          tool: z.object({ name: z.string() }).catchall(z.unknown()),
        }),
      )
      .min(1)
      .max(limits.include),
    dropped: z.array(dropped).max(limits.include),
  }),
]);
type Refusal = Extract<AgentChannelApiDraftResponse, { status: "refused" }>;
export const draftRefusal = (code: ApiDraftRefusal): Refusal => ({
  status: "refused",
  code,
  sentence: API_DRAFT_REFUSAL_SENTENCES[code],
});
async function read(
  bytes: Uint8Array,
  selection: { specUrl: string; filter?: string | undefined; include?: string[] },
) {
  if (bytes.byteLength > limits.specBytes) return draftRefusal("spec_too_large");
  const result = await reader({
    script: new URL("./openapi-worker.mjs", import.meta.url),
    input: bytes,
    answer,
    args: [
      JSON.stringify({
        ...selection,
        maxBytes: limits.specBytes,
        indexRows: limits.indexRows,
        indexBytes: limits.indexBytes,
        answerBytes: OPENAPI_PARSE_CAPS.answerBytes,
      }),
    ],
  });
  if (!result.ok) return draftRefusal(result.code === "busy" ? "parser_busy" : "spec_invalid");
  return result.value.status === "refused" ? draftRefusal(result.value.code) : result.value;
}
export async function openApiIndex(
  bytes: Uint8Array,
  { specUrl, filter }: { specUrl: string; filter?: string | undefined },
) {
  const result = await read(bytes, { specUrl, filter });
  if (result.status === "refused") return result;
  return result.status === "index" && AgentChannelApiDraftResponse.safeParse(result).success
    ? result
    : draftRefusal("spec_invalid");
}
type Selection = Omit<Extract<ApiDraftSource, { mode: "include" }>, "mode" | "kind" | "url"> & {
  specUrl: string;
};
export async function openApiCandidate(bytes: Uint8Array, options: Selection) {
  const { include, specUrl, names, descriptions, keyCheck, title } = options;
  const result = await read(bytes, { specUrl, include });
  if (result.status === "refused") return result;
  if (result.status !== "candidate") return draftRefusal("spec_invalid");
  const tools = result.selected.map(({ key, tool }) => ({
    ...tool,
    name: names?.[key] ?? tool.name,
    ...(descriptions?.[key] !== undefined ? { description: descriptions[key] } : {}),
  }));
  const parsed = ApiConnectorDefinition.safeParse({
    format: API_CONNECTOR_FORMAT,
    name: title ?? result.name,
    baseUrl: result.baseUrl,
    auth: result.auth,
    tools,
    ...(keyCheck
      ? { keyCheck: tools[result.selected.findIndex((r) => r.key === keyCheck)]?.name ?? "" }
      : {}),
  });
  if (!parsed.success)
    return {
      ...draftRefusal("api_definition_invalid"),
      issues: parsed.error.issues.map((e) => ({ path: e.path.join(".").slice(0, 512), code: e.message })),
    };
  return { status: "candidate" as const, definition: parsed.data, dropped: result.dropped };
}
