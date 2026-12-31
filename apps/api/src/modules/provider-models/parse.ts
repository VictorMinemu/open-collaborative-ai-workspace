import {
  isConversationModel,
  type ModelFacts,
  modelLine,
  NO_FACTS,
  type ProviderModel,
  type ProviderModelStatus,
} from "@ocw/contracts";
import { z } from "zod";

/**
 * What the providers' lists say, read leniently (ADR-0187): an unknown field is ignored, a broken entry is skipped, an
 * answer of another shape is `null` (never an empty list), so an odd answer can never empty what was known.
 */

/** One listed model, before it is merged with what was known. */
export type Listed = Pick<
  ProviderModel,
  "id" | "label" | "line" | "releasedAt" | "retiresAt" | "status" | "facts"
>;

export interface Page {
  models: Listed[];
  /** Entries of the page, offerable or not: an answer with none is not a list. */
  seen: number;
  /** Anthropic: the cursor of the next page. */
  next: string | null;
}

const supported = z
  .object({ supported: z.boolean() })
  .transform((v) => v.supported)
  .nullish()
  .catch(null);
const count = z.number().int().positive().nullish().catch(null);
const text = z.string().max(200).nullish().catch(null);
const Id = z.string().min(1).max(200);

/** Unix seconds or an ISO date; anything else is unknown. */
const When = z
  .union([z.number(), z.string()])
  .nullish()
  .catch(null)
  .transform((v) => {
    if (v === null || v === undefined || v === 0) return null;
    const date = typeof v === "number" ? new Date(v * 1000) : new Date(v);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  });

function entries<T extends z.ZodType>(json: unknown, key: string, schema: T): z.output<T>[] | null {
  const list = (json as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(list)) return null;
  return list.flatMap((raw) => {
    const parsed = schema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
}

// ---------------------------------------------------------------- Anthropic

const AnthropicModel = z.object({
  id: Id,
  display_name: text,
  created_at: When,
  line: text,
  lifecycle: z.enum(["active", "deprecated", "retired"]).nullish().catch(null),
  retires_at: When,
  max_input_tokens: count,
  max_tokens: count,
  capabilities: z
    .object({
      image_input: supported,
      pdf_input: supported,
      thinking: z
        .object({ types: z.object({ adaptive: supported }).nullish() })
        .nullish()
        .catch(null),
      effort: z.record(z.string(), z.unknown()).nullish().catch(null),
    })
    .nullish()
    .catch(null),
});

/** `claude-haiku-4-5-20251001` is `claude-haiku-4-5`: the short id is the one people have chosen. */
const shortClaudeId = (id: string) => /^(claude-[a-z]+-\d+-\d+)-\d{8}$/u.exec(id)?.[1] ?? id;

function claudeEfforts(effort: Record<string, unknown> | null | undefined): string[] | null {
  if (!effort) return null;
  if (effort.supported === false) return [];
  const levels = Object.entries(effort).filter(
    ([, v]) => typeof v === "object" && v !== null && (v as { supported?: unknown }).supported === true,
  );
  return levels.map(([name]) => name.slice(0, 24)).slice(0, 12);
}

export function parseAnthropic(json: unknown): Page | null {
  const list = entries(json, "data", AnthropicModel);
  if (!list) return null;
  const page = z
    .object({ has_more: z.boolean().catch(false), last_id: z.string().nullish().catch(null) })
    .safeParse(json);
  const models = list
    .filter((m) => isConversationModel("anthropic", m.id))
    .map((m): Listed => {
      const id = shortClaudeId(m.id);
      return {
        id,
        label: m.display_name?.slice(0, 120) || null,
        line: m.line ? `claude-${m.line}` : modelLine(id),
        releasedAt: m.created_at,
        retiresAt: m.retires_at,
        status: m.lifecycle ?? "active",
        facts: {
          ...NO_FACTS,
          image: m.capabilities?.image_input ?? null,
          pdf: m.capabilities?.pdf_input ?? null,
          contextWindow: m.max_input_tokens ?? null,
          maxOutputTokens: m.max_tokens ?? null,
          efforts: claudeEfforts(m.capabilities?.effort),
          adaptiveThinking: m.capabilities?.thinking?.types?.adaptive ?? null,
        },
      };
    });
  return {
    models,
    seen: list.length,
    next: page.success && page.data.has_more ? (page.data.last_id ?? null) : null,
  };
}

// ---------------------------------------------------------------- the public catalogue (OpenRouter's shape)

const price = z.coerce.number().nonnegative().max(0.1).nullish().catch(null);
const CatalogueModel = z.object({
  id: Id,
  name: text,
  created: When,
  expiration_date: When,
  context_length: count,
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish().catch(null),
      output_modalities: z.array(z.string()).nullish().catch(null),
    })
    .nullish()
    .catch(null),
  top_provider: z.object({ max_completion_tokens: count }).nullish().catch(null),
  supported_parameters: z.array(z.string()).nullish().catch(null),
  pricing: z.object({ prompt: price, completion: price, input_cache_read: price }).nullish().catch(null),
  reasoning: z
    .object({ supported_efforts: z.array(z.string().max(24)).max(12).nullish().catch(null) })
    .nullish()
    .catch(null),
});

/** What a described model says of itself besides its facts. */
export interface Described {
  facts: ModelFacts;
  tools: boolean | null;
  textOutputOnly: boolean | null;
}

const perMillion = (v: number) => Math.round(v * 1e6 * 1e6) / 1e6;

function describe(m: z.output<typeof CatalogueModel>): Described {
  const inputs = m.architecture?.input_modalities ?? null;
  const outputs = m.architecture?.output_modalities ?? null;
  const tools = m.supported_parameters ? m.supported_parameters.includes("tools") : null;
  const prompt = m.pricing?.prompt ?? null;
  const completion = m.pricing?.completion ?? null;
  return {
    tools,
    textOutputOnly: outputs ? outputs.length > 0 && outputs.every((o) => o === "text") : null,
    facts: {
      image: inputs ? inputs.includes("image") : null,
      pdf: inputs ? inputs.includes("file") : null,
      audio: inputs ? inputs.includes("audio") : null,
      tools,
      contextWindow: m.context_length ?? null,
      maxOutputTokens: m.top_provider?.max_completion_tokens ?? null,
      // `none` turns reasoning off; it is not a level.
      efforts: m.reasoning?.supported_efforts?.filter((e) => e !== "none") ?? null,
      adaptiveThinking: null,
      price:
        prompt === null || completion === null
          ? null
          : {
              input: perMillion(prompt),
              output: perMillion(completion),
              cachedInput:
                typeof m.pricing?.input_cache_read === "number"
                  ? perMillion(m.pricing.input_cache_read)
                  : null,
            },
    },
  };
}

export function parseOpenRouter(json: unknown): Page | null {
  const list = entries(json, "data", CatalogueModel);
  if (!list) return null;
  const models = list.flatMap((m): Listed[] => {
    const d = describe(m);
    if (!isConversationModel("openrouter", m.id, d)) return [];
    // "Anthropic: Claude Opus 6" is "Claude Opus 6" next to the provider's own name.
    const label = m.name?.replace(/^[^:]{1,40}: /u, "").slice(0, 120) || null;
    const retired = m.expiration_date !== null && Date.parse(m.expiration_date) <= Date.now();
    const status: ProviderModelStatus = retired ? "retired" : m.expiration_date ? "deprecated" : "active";
    return [
      {
        id: m.id,
        label,
        line: modelLine(m.id),
        releasedAt: m.created,
        retiresAt: m.expiration_date,
        status,
        facts: d.facts,
      },
    ];
  });
  return { models, seen: list.length, next: null };
}

/** One spelling for both sides: Anthropic writes `claude-opus-5-6`, the catalogue `anthropic/claude-opus-5.6`. */
export const catalogueKey = (author: string, modelId: string) =>
  `${author}/${modelId}`.toLowerCase().replaceAll(".", "-");

/** What the catalogue says of every OpenAI and Anthropic model, by `catalogueKey`. */
export function parseCatalogue(json: unknown): Record<string, Described> | null {
  const list = entries(json, "data", CatalogueModel);
  if (!list) return null;
  const out: Record<string, Described> = {};
  for (const m of list) {
    if (!/^(?:openai|anthropic)\/[^:]+$/u.test(m.id)) continue;
    const slash = m.id.indexOf("/");
    out[catalogueKey(m.id.slice(0, slash), m.id.slice(slash + 1))] = describe(m);
  }
  return Object.keys(out).length > 0 ? out : null;
}

// ---------------------------------------------------------------- OpenAI

const OpenAIModel = z.object({ id: Id, created: When, shutdown_date: When });

export function parseOpenAI(json: unknown, catalogue: Record<string, Described> | null): Page | null {
  const list = entries(json, "data", OpenAIModel);
  if (!list) return null;
  const models = list.flatMap((m): Listed[] => {
    const described = catalogue?.[catalogueKey("openai", m.id)];
    if (!isConversationModel("openai", m.id, described)) return [];
    const gone = m.shutdown_date !== null && Date.parse(m.shutdown_date) <= Date.now();
    return [
      {
        id: m.id,
        label: null,
        line: modelLine(m.id),
        releasedAt: m.created,
        retiresAt: m.shutdown_date,
        status: gone ? "retired" : m.shutdown_date ? "deprecated" : "active",
        facts: described?.facts ?? NO_FACTS,
      },
    ];
  });
  return { models, seen: list.length, next: null };
}

/** Fills what the provider left unsaid with what the catalogue says; the provider's own word always wins. */
export function fillFacts(own: ModelFacts, other: ModelFacts | undefined): ModelFacts {
  if (!other) return own;
  const out: Record<string, unknown> = { ...own };
  for (const key of Object.keys(own) as (keyof ModelFacts)[]) out[key] = own[key] ?? other[key];
  return out as ModelFacts;
}
