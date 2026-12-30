import type {
  AgentChannelSubscriptionModels,
  ModelsCheckEvent,
  SubscriptionModel,
} from "./agent-channel-protocol.js";
import type { EventStreamLogger } from "./event-stream.js";
import { isChatgptProfileId, isRefreshFence, isUsableCredential, storedExpiresAt } from "./oauth-health.js";

/**
 * ADR-0187: which models the ChatGPT plan signed in here has today. The API cannot ask, because the sign-in never leaves
 * this cell; so the cell reads the list Codex itself reads and answers with ids and what each model declares.
 *
 * It only reads: nothing is generated, no credential is refreshed (OpenClaw does that when it uses it), and no token,
 * address or error text is logged or reported.
 */

export const PLAN_MODELS_URL = "https://chatgpt.com/backend-api/codex/models";
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 200;
const HANDLED_KEPT = 64;

type Credential = Record<string, unknown>;
type Failure = Extract<AgentChannelSubscriptionModels, { ok: false }>["error"];
type Answer = { ok: true; models: SubscriptionModel[] } | { ok: false; error: Failure };

const str = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : null);

/** The plan's list, read leniently: an unknown field is ignored and a broken entry skipped. Null: not a list. */
export function planModelsOf(json: unknown): SubscriptionModel[] | null {
  const list = (json as { models?: unknown } | null)?.models;
  if (!Array.isArray(list)) return null;
  return list
    .flatMap((raw): SubscriptionModel[] => {
      const m = (raw ?? {}) as Record<string, unknown>;
      if (typeof m.slug !== "string" || !m.slug || m.slug.length > 200) return [];
      // Codex itself hides these from people.
      if (typeof m.visibility === "string" && m.visibility !== "list") return [];
      const inputs = Array.isArray(m.input_modalities) ? m.input_modalities : null;
      const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : null;
      const window = m.context_window;
      return [
        {
          id: m.slug,
          label: str(m.display_name, 120),
          image: inputs ? inputs.includes("image") : null,
          contextWindow: typeof window === "number" && Number.isInteger(window) && window > 0 ? window : null,
          efforts: levels
            ? levels
                .map((l) => str(typeof l === "string" ? l : (l as { effort?: unknown } | null)?.effort, 24))
                .filter((l): l is string => l !== null && l !== "none")
                .slice(0, 12)
            : null,
        },
      ];
    })
    .slice(0, MAX_MODELS);
}

/** Only what every account has: a turn may run on any of them. */
export function commonModels(lists: readonly SubscriptionModel[][]): SubscriptionModel[] {
  const [first = [], ...rest] = lists;
  return first.filter((m) => rest.every((l) => l.some((x) => x.id === m.id)));
}

export function createPlanModels(opts: {
  /** OpenClaw's stored ChatGPT sign-ins, by profile id. */
  credentials(): Promise<Record<string, Credential>> | Record<string, Credential>;
  report(body: AgentChannelSubscriptionModels): Promise<void>;
  log: EventStreamLogger;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) {
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const handled: string[] = [];

  function usable(event: ModelsCheckEvent, stored: Record<string, Credential>): Credential[] {
    const asked = new Set(event.profileIds);
    return Object.entries(stored).flatMap(([id, cred]) => {
      if (!isChatgptProfileId(id) || (asked.size > 0 && !asked.has(id))) return [];
      if (!isUsableCredential(cred) || isRefreshFence(cred) || !str(cred.access, 100_000)) return [];
      const expires = storedExpiresAt(cred);
      return expires !== null && Date.parse(expires) <= now() ? [] : [cred];
    });
  }

  async function ask(cred: Credential, clientVersion: string): Promise<Answer> {
    const url = `${PLAN_MODELS_URL}?client_version=${encodeURIComponent(clientVersion)}`;
    const account = str(cred.accountId, 200);
    try {
      const res = await fetchImpl(url, {
        headers: {
          authorization: `Bearer ${cred.access as string}`,
          ...(account ? { "ChatGPT-Account-ID": account } : {}),
          accept: "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) return { ok: false, error: "refused" };
      if (res.status === 429 || res.status >= 500) return { ok: false, error: "unreachable" };
      if (res.status !== 200) return { ok: false, error: "bad_answer" };
      const text = await res.text();
      if (text.length > MAX_BYTES) return { ok: false, error: "bad_answer" };
      let models: SubscriptionModel[] | null = null;
      try {
        models = planModelsOf(JSON.parse(text));
      } catch {
        // Not JSON: an odd answer.
      }
      return models && models.length > 0 ? { ok: true, models } : { ok: false, error: "bad_answer" };
    } catch {
      return { ok: false, error: "unreachable" };
    }
  }

  return {
    /** Answers one question of the API; never throws. */
    async handle(event: ModelsCheckEvent): Promise<void> {
      const { requestId } = event;
      if (now() >= Date.parse(event.startBefore) || handled.includes(requestId)) return;
      handled.push(requestId);
      if (handled.length > HANDLED_KEPT) handled.shift();
      let answer: Answer = { ok: false, error: "no_credential" };
      try {
        const answers: Answer[] = [];
        for (const cred of usable(event, await opts.credentials()))
          answers.push(await ask(cred, event.clientVersion));
        // One account that does not answer today never hides what the others say.
        const lists = answers.flatMap((a) => (a.ok ? [a.models] : []));
        if (lists.length > 0) answer = { ok: true, models: commonModels(lists) };
        else if (answers[0]) answer = answers[0];
      } catch {
        // The sign-ins could not be read: the same as having none, and the API asks again.
      }
      opts.log.info?.(
        `model check ${requestId}: ${answer.ok ? `${answer.models.length} models` : answer.error}`,
      );
      await opts
        .report({ requestId, ...answer })
        .catch(() => opts.log.warn?.(`model check ${requestId}: not reported (asked again later)`));
    },
  };
}
export type PlanModels = ReturnType<typeof createPlanModels>;
