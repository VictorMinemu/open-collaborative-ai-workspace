import { z } from "zod";
import type { ModelProviderKind } from "./agent";
import { IsoDateTime } from "./common";

/**
 * What is known about a provider's models (ADR-0187). Providers release models without us releasing anything, so what a
 * model accepts is read from what is DECLARED about it (the provider's own list, else the public catalogue). Only when
 * nobody says anything does the family decide, without versions: a rule that names versions breaks at the next release.
 */

const flag = z.boolean().nullable();
const tokens = z.number().int().positive().max(1_000_000_000).nullable();

/** Declared data. `null` always means "nobody says", never "no". */
export const ModelFacts = z.object({
  image: flag,
  pdf: flag,
  audio: flag,
  tools: flag,
  contextWindow: tokens,
  maxOutputTokens: tokens,
  /** The reasoning levels it takes, as the provider names them. An empty list: it takes none. */
  efforts: z.array(z.string().max(24)).max(12).nullable(),
  /** Claude: thinks adaptively (`thinking: {type: "adaptive"}`). */
  adaptiveThinking: flag,
  /** Standard price in USD per million tokens. */
  price: z
    .object({
      input: z.number().nonnegative().max(100_000),
      output: z.number().nonnegative().max(100_000),
      cachedInput: z.number().nonnegative().max(100_000).nullable(),
    })
    .nullable(),
});
export type ModelFacts = z.infer<typeof ModelFacts>;

export const NO_FACTS: ModelFacts = Object.freeze({
  image: null,
  pdf: null,
  audio: null,
  tools: null,
  contextWindow: null,
  maxOutputTokens: null,
  efforts: null,
  adaptiveThinking: null,
  price: null,
});

export const ProviderModelStatus = z.enum(["active", "deprecated", "retired"]);
export type ProviderModelStatus = z.infer<typeof ProviderModelStatus>;

export const ProviderModelState = z.enum(["none", "auto", "declined", "waiting"]);
export type ProviderModelState = z.infer<typeof ProviderModelState>;

/** One model of an organization's provider, as the last good check left it. */
export const ProviderModel = z.object({
  id: z.string().min(1).max(200),
  /** The provider's own name for it, when it gives one. */
  label: z.string().min(1).max(120).nullable(),
  /** The models it replaces and is replaced by share it (Claude's `line`, else the id without its version). */
  line: z.string().min(1).max(200),
  releasedAt: IsoDateTime.nullable(),
  retiresAt: IsoDateTime.nullable(),
  status: ProviderModelStatus,
  facts: ModelFacts,
  firstSeenAt: IsoDateTime,
  /** Since when the provider's list no longer has it. It is kept: somebody may be using it. */
  missingSince: IsoDateTime.nullable(),
  /**
   * What was decided about it. `auto`: the check turned it on and no administrator has saved the list since, so Auto
   * chats never pick it. `declined`: an administrator turned it off, so neither it nor the next of its line comes back
   * by itself. `waiting`: it has no known price and the company caps its daily cost.
   */
  state: ProviderModelState,
});
export type ProviderModel = z.infer<typeof ProviderModel>;

/**
 * The models bots ran on before ADR-0187. The cell declares them exactly as it always did, because OpenClaw ships its
 * own entry for each; every other model is declared from what is known about it. Closed: never add to it.
 */
export const CELL_NATIVE_MODELS: ReadonlySet<string> = new Set([
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-haiku-4-5",
  "openai/gpt-5",
  "openai/gpt-5-mini",
  "openai/gpt-4.1",
  "openrouter/anthropic/claude-sonnet-5.5",
  "openrouter/openai/gpt-5",
  "openai-codex/gpt-6-astra",
  "openai-codex/gpt-5.6-terra",
  "openai-codex/gpt-5.6-luna",
  "openai-codex/gpt-5.5",
]);

/** At most this many models are kept per provider. */
export const PROVIDER_MODELS_MAX = 400;
/** A model released longer ago than this is never turned on by itself (it is offered in Settings). */
export const NEW_MODEL_WINDOW_DAYS = 180;

export const ModelCheckError = z.enum([
  "unreachable",
  "refused",
  "bad_answer",
  "no_credential",
  /** ChatGPT plan: the bots' runtime did not answer. */
  "runtime_silent",
]);
export type ModelCheckError = z.infer<typeof ModelCheckError>;

export interface ModelCapabilities {
  image: boolean;
  pdf: boolean;
  /** Nothing sends audio to a chat model today (recordings are read as text, ADR-0164); this only tells the truth. */
  audio: boolean;
}

/** Words of model ids that are not for conversation. OpenAI's list declares nothing, so the id is all there is. */
const NOT_CONVERSATION =
  /(?:^|[-/])(?:audio|realtime|live|transcribe|tts|voice|speech|image|embedding|moderation|search|instruct|research|oss|translate|whisper|computer-use|guard|safeguard|chat-latest)(?=[-.:/]|$)/u;
/** GPT families that take no pictures although they share the name (checked model by model, ADR-0187). */
const GPT_TEXT_ONLY = /(?:^|[-/])cyber(?=[-.:/]|$)/u;

/** GPT generation 5 and later, whatever comes; before it, the closed list of the ones that read images. */
function gptFamily(id: string): boolean {
  if (NOT_CONVERSATION.test(id)) return false;
  const generation = /^gpt-(\d{1,3})(?=[-.]|$)/u.exec(id);
  if (generation) return Number(generation[1]) >= 5 || /^gpt-4\.1(?=-|$)/u.test(id);
  return /^(?:gpt-4o|o3|o4-mini)(?=-|$)/u.test(id) && !/^o3-mini/u.test(id);
}
const claudeFamily = (id: string) => /^claude-/u.test(id);

/** What the family alone says, for a model nobody describes. No versions, except the closed past of GPT-4. */
function familyCapabilities(provider: string, id: string): ModelCapabilities {
  const none = { image: false, pdf: false, audio: false };
  const gpt = (m: string) => gptFamily(m) && !GPT_TEXT_ONLY.test(m);
  switch (provider) {
    case "anthropic":
      return claudeFamily(id) ? { ...none, image: true, pdf: true } : none;
    case "openai":
    case "openai-codex":
      return gpt(id) ? { ...none, image: true, pdf: true } : none;
    case "openrouter": {
      const slash = id.indexOf("/");
      const author = id.slice(0, slash);
      const model = id.slice(slash + 1);
      if (author === "anthropic" && claudeFamily(model)) return { ...none, image: true, pdf: true };
      return { ...none, image: (author === "openai" && gpt(model)) || /^google\/gemini-/u.test(id) };
    }
    case "mock":
      return { ...none, image: true, pdf: true };
    default:
      return none;
  }
}

/**
 * The one rule for what a model accepts, for bots, AI chats, the cell and the web: what is declared about it first,
 * its family when nobody says, nothing when the family is unknown.
 */
export function modelCapabilities(
  provider: string,
  modelId: string,
  facts?: Pick<ModelFacts, "image" | "pdf" | "audio"> | null,
): ModelCapabilities {
  const family = familyCapabilities(provider, modelId.toLowerCase());
  return {
    image: facts?.image ?? family.image,
    // Through OpenRouter a PDF only goes to Claude as it is, whatever its list says of the others.
    pdf: provider === "openrouter" ? family.pdf : (facts?.pdf ?? family.pdf),
    audio: facts?.audio ?? family.audio,
  };
}

/** Whether a model reads images, so a picture sent to it is worth sending (`modelCapabilities`). */
export function modelAcceptsImages(
  provider: string,
  modelId: string,
  facts?: Pick<ModelFacts, "image" | "pdf" | "audio"> | null,
): boolean {
  return modelCapabilities(provider, modelId, facts).image;
}

/** Claude 4 and earlier: `claude-3-5-sonnet-…`, `claude-opus-4-1`. Closed: no model will join it. */
const OLD_CLAUDE = /^claude-(?:[a-z]+-)?[0-4](?=[-.@]|$)/u;

/** Whether this Claude thinks adaptively: declared, else every one after Claude 4. */
export function claudeThinksAdaptively(modelId: string, facts?: ModelFacts | null): boolean {
  const id = modelId.toLowerCase();
  return claudeFamily(id) && (facts?.adaptiveThinking ?? !OLD_CLAUDE.test(id));
}

/** Whether this GPT reasons (takes an effort): declared, else generation 5 and later. */
export function gptReasons(modelId: string, facts?: ModelFacts | null): boolean {
  if (facts?.efforts) return facts.efforts.length > 0;
  const generation = /^gpt-(\d{1,3})(?=[-.]|$)/u.exec(modelId.toLowerCase());
  return !!generation && Number(generation[1]) >= 5;
}

const CHAT_EFFORTS = ["low", "medium", "high"] as const;
/** Whether the Effort control applies to a model: it takes the three levels a chat offers. */
export function modelTakesEffort(provider: string, modelId: string, facts?: ModelFacts | null): boolean {
  if (facts?.efforts && !CHAT_EFFORTS.every((e) => facts.efforts?.includes(e))) return false;
  switch (provider) {
    case "anthropic":
      return claudeThinksAdaptively(modelId, facts);
    case "openai":
    case "openai-codex":
      return gptReasons(modelId, facts);
    default:
      return false;
  }
}

/**
 * Whether a listed model is for conversation. The provider's own words win when they say something (a text output, no
 * tools); OpenAI's list says nothing, so there the id must look like a GPT, or be described by the public catalogue, and carry no
 * other trade's name.
 */
export function isConversationModel(
  provider: string,
  modelId: string,
  declared: { textOutputOnly?: boolean | null; tools?: boolean | null } = {},
): boolean {
  const id = modelId.toLowerCase();
  if (declared.textOutputOnly === false || declared.tools === false) return false;
  // Variants of one model (`:free`, `:batch`), and names that move from one model to another (`~…-latest`).
  if (id.includes(":") || id.startsWith("~") || /-latest$/u.test(id)) return false;
  switch (provider) {
    case "anthropic":
      return claudeFamily(id);
    case "openai":
    case "openai-codex":
      // A dated snapshot is the same model under another id; a restricted one answers only to approved companies.
      if (/-\d{4}-\d{2}-\d{2}$/u.test(id) || GPT_TEXT_ONLY.test(id) || NOT_CONVERSATION.test(id))
        return false;
      return gptFamily(id) || (declared.textOutputOnly === true && declared.tools === true);
    case "openrouter":
      return !NOT_CONVERSATION.test(id);
    default:
      return false;
  }
}

const NUMBERS = /^\d+(?:\.\d+)*$/u;

/** The numbers of an id in order: `gpt-7.1-sol` is [7, 1]. A date is not a version. */
export function modelVersion(modelId: string): number[] {
  return modelId
    .split("-")
    .filter((part) => NUMBERS.test(part) && part.length < 8)
    .flatMap((part) => part.split(".").map(Number));
}

/** Above 0 when `a` is a later version than `b` (both of one line). */
export function compareVersions(a: string, b: string): number {
  const x = modelVersion(a);
  const y = modelVersion(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The id without its version: `gpt-7.1-sol` and `gpt-6-sol` are one line, `gpt-6-luna` another. */
export function modelLine(modelId: string): string {
  const line = modelId
    .toLowerCase()
    .split("-")
    .filter((part) => !NUMBERS.test(part))
    .join("-");
  return line || modelId.toLowerCase();
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** A readable name for an id no list names: "gpt-7.1-sol" is "GPT-7.1 Sol", "claude-opus-6" is "Claude Opus 6". */
export function readableModelName(provider: ModelProviderKind | string, modelId: string): string {
  if (provider === "openrouter") {
    const slash = modelId.indexOf("/");
    const author = modelId.slice(0, slash);
    if (author !== "anthropic" && author !== "openai") return modelId;
    const own = readableModelName(author, modelId.slice(slash + 1));
    return own === modelId.slice(slash + 1) ? modelId : own;
  }
  if (provider === "openai" || provider === "openai-codex") {
    const m = /^gpt-(\d+(?:\.\d+)?)((?:-[a-z]+)*)$/u.exec(modelId);
    if (!m) return modelId;
    const words = (m[2] ?? "").split("-").filter(Boolean).map(capital);
    return [`GPT-${m[1]}`, ...words].join(" ");
  }
  if (provider === "anthropic") {
    const m = /^claude((?:-[a-z]+)+)-(\d{1,2})(?:[-.](\d{1,2}))?$/u.exec(modelId);
    if (!m) return modelId;
    const words = (m[1] ?? "").split("-").filter(Boolean).map(capital);
    return ["Claude", ...words, m[3] ? `${m[2]}.${m[3]}` : m[2]].join(" ");
  }
  return modelId;
}
