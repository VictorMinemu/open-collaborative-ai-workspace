import {
  CELL_NATIVE_MODELS,
  type CellModelInfo,
  claudeThinksAdaptively,
  gptReasons,
  type ModelProviderKind,
} from "@ocw/contracts";
import type { KnownModels } from "./store";

/** What a model nobody describes is assumed to hold. Low enough to be true of every one of its family today. */
const CLAUDE_LIMITS = { contextWindow: 200_000, maxOutputTokens: 64_000 };
const GPT_LIMITS = { contextWindow: 400_000, maxOutputTokens: 128_000 };

/**
 * What the bots' runtime is told about a model it does not ship (ADR-0187). OpenClaw knows the models of its own
 * release; for any other it needs its limits and whether it reasons, or it talks to it as to an old one. The models
 * bots ran on before are left to it, exactly as they were.
 */
export function cellModelInfo(
  known: KnownModels,
  provider: ModelProviderKind,
  ids: readonly string[],
): { modelInfo?: CellModelInfo[] } {
  const modelInfo = ids.flatMap((id): CellModelInfo[] => {
    if (CELL_NATIVE_MODELS.has(`${provider}/${id}`)) return [];
    const facts = known.facts(provider, id);
    const about = { id, name: known.label(provider, id) };
    const limits = (assumed: typeof GPT_LIMITS) => ({
      contextWindow: facts?.contextWindow ?? assumed.contextWindow,
      // Never more than half of what it holds: a declared maximum can be as large as the window itself.
      maxOutputTokens: Math.min(
        facts?.maxOutputTokens ?? assumed.maxOutputTokens,
        Math.ceil((facts?.contextWindow ?? assumed.contextWindow) / 2),
      ),
    });
    const efforts = facts?.efforts?.length ? { efforts: facts.efforts } : {};
    switch (provider) {
      case "anthropic":
        // An older Claude is one OpenClaw already ships.
        if (!claudeThinksAdaptively(id, facts)) return [];
        return [{ ...about, ...limits(CLAUDE_LIMITS), reasoning: true, ...efforts }];
      case "openai":
        if (!gptReasons(id, facts)) return [];
        return [{ ...about, ...limits(GPT_LIMITS), reasoning: true, ...efforts }];
      case "openai-codex":
        return [
          {
            ...about,
            ...limits(GPT_LIMITS),
            reasoning: gptReasons(id, facts),
            ...efforts,
            images: known.images(provider, id),
          },
        ];
      case "openrouter":
        if (!facts?.contextWindow) return [];
        return [{ ...about, ...limits({ contextWindow: facts.contextWindow, maxOutputTokens: 64_000 }) }];
      default:
        return [];
    }
  });
  return modelInfo.length > 0 ? { modelInfo } : {};
}
