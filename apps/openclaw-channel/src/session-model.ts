/**
 * D-15 / D-24 (07.24): a run-owned session gets the model its automation chose through OpenClaw's own gateway method
 * `sessions.patch {key, model: "<provider>/<modelId>"}`, which writes the session entry's `providerOverride` /
 * `modelOverride` (OpenClaw honours a per-turn override only for heartbeats). OpenClaw checks the model against the
 * agent's allowlist and refuses anything else; the API re-checks `isModelAllowed` at every fire before asking.
 *
 * The call goes over `callGatewayFromCli` (public `openclaw/plugin-sdk/gateway-runtime`), the loopback client behind
 * `openclaw gateway call` that agent-delete.ts already uses: no new port, no token on any command line. One call per
 * patch with a bounded timeout and no retry, so a hanging gateway never holds a dispatch. Every failure (module missing,
 * gateway error, an answer without `ok: true`, an empty model) is the single refusal `model_patch_failed`; the log line
 * carries only the agent id parsed from the session key and the code, never the error text, the key's other parts,
 * the model or any prompt.
 */

import type { CellSnapshot } from "./agent-channel-protocol.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { cellModelNaming, resolveExtraModels, splitModelRef } from "./reconciler.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 15_000;
/** `agent:<agentId>:<rest>`; only an id of these characters is ever logged. */
const AGENT_SESSION_KEY = /^agent:([A-Za-z0-9_-]{1,64}):/u;
/** One path segment: OpenClaw splits `<provider>/<modelId>` on the first slash, so the provider has none. */
const PROVIDER_ID = /^[A-Za-z0-9._-]{1,64}$/u;
const MAX_MODEL_ID = 200;

type CallGatewayFromCli = (
  method: string,
  opts: { json?: boolean; timeout?: string },
  params?: unknown,
  extra?: { progress?: boolean },
) => Promise<unknown>;

export type SessionModel = { provider: string; modelId: string };

export type SessionModelPatchResult = { ok: true } | { ok: false; code: "model_patch_failed" };

export type SessionModelPatcher = {
  /** Switches the session's model; a refusal is returned (and logged by id), never thrown. */
  patch(sessionKey: string, model: SessionModel): Promise<SessionModelPatchResult>;
};

const REFUSED: SessionModelPatchResult = { ok: false, code: "model_patch_failed" };

export function createSessionModelPatcher(
  opts: {
    /** Test seam: the `openclaw/plugin-sdk/gateway-runtime` module. */
    load?: () => Promise<{ callGatewayFromCli: CallGatewayFromCli }>;
    /** Per-call timeout (default 10 s, capped at 15 s). */
    timeoutMs?: number;
    log?: { info?: (m: string) => void; warn?: (m: string) => void };
  } = {},
): SessionModelPatcher {
  // Literal specifier: OpenClaw's plugin loader only aliases `openclaw/plugin-sdk/*` it can see statically.
  const load =
    opts.load ??
    (async () =>
      (await import("openclaw/plugin-sdk/gateway-runtime")) as unknown as {
        callGatewayFromCli: CallGatewayFromCli;
      });
  const requested = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;

  const agentOf = (sessionKey: string) => AGENT_SESSION_KEY.exec(sessionKey)?.[1] ?? "?";
  const refuse = (sessionKey: string): SessionModelPatchResult => {
    opts.log?.warn?.(`session model not patched for agent ${agentOf(sessionKey)} (model_patch_failed)`);
    return REFUSED;
  };

  return {
    async patch(sessionKey, model) {
      const provider = typeof model?.provider === "string" ? model.provider.trim() : "";
      const modelId = typeof model?.modelId === "string" ? model.modelId.trim() : "";
      if (
        typeof sessionKey !== "string" ||
        sessionKey.length === 0 ||
        !PROVIDER_ID.test(provider) ||
        modelId.length === 0 ||
        modelId.length > MAX_MODEL_ID
      ) {
        return refuse(typeof sessionKey === "string" ? sessionKey : "");
      }
      let answer: unknown;
      try {
        answer = await (await load()).callGatewayFromCli(
          "sessions.patch",
          { json: true, timeout: String(timeoutMs) },
          { key: sessionKey, model: `${provider}/${modelId}` },
          { progress: false },
        );
      } catch {
        return refuse(sessionKey);
      }
      if ((answer as { ok?: unknown } | null)?.ok !== true) return refuse(sessionKey);
      opts.log?.info?.(`session model patched for agent ${agentOf(sessionKey)} (sessions.patch)`);
      return { ok: true };
    },
  };
}

/**
 * 07.24-26 (D-15, D-24): the OpenClaw ref a run of `openClawAgentId` may be switched to for the bot catalog `model`
 * (`{provider kind, modelId}`, what the API sends), or null. Only the bot's own model or one of its snapshot
 * `extraModelRefs` (which the API filtered with `isModelAllowed`), named as the reconciler names them (the renamed
 * API-key OpenAI provider, a signed-in subscription's `openai/<model>`); never a model of another bot or the cell's.
 */
export function turnModelRef(
  cell: Pick<CellSnapshot, "agents" | "providers" | "subscriptions" | "accountPool"> | undefined,
  readySubscriptions: ReadonlySet<string>,
  openClawAgentId: string,
  model: SessionModel,
): string | null {
  const agent = cell?.agents.find((a) => openClawAgentIdFor(a.id) === openClawAgentId);
  if (!cell || !agent || agent.status === "disabled") return null;
  // The cell's provider id for the catalog's provider kind (`mock` is the cell's `fake`).
  const providerId =
    cell.providers.find((p) => p.kind === model.provider)?.id ??
    cell.subscriptions?.find((s) => s.kind === model.provider)?.id ??
    (agent.model.provider === model.provider ? agent.model.providerId : null);
  if (!providerId) return null;
  const apiRef = `${providerId}/${model.modelId}`;
  if (apiRef !== agent.modelRef && !(agent.extraModelRefs ?? []).includes(apiRef)) return null;
  const [resolved] = resolveExtraModels(
    { extraModelRefs: [apiRef] },
    cellModelNaming(cell),
    readySubscriptions,
  );
  return resolved?.ref ?? null;
}

/**
 * 07.24-26 (D-15, D-24): before a turn is dispatched, switch its session to the run's model. No model → nothing to do
 * (`{ok: true}`, nothing looked up). Otherwise `refFor` names the model as OpenClaw does (null when it is not one of the
 * agent's) and the patcher switches the session once; anything else (no ref, a malformed one, a lookup that throws, a
 * refused patch) is `model_patch_failed`, and the caller must then not dispatch the turn on any model.
 */
export async function applyTurnModel(p: {
  model: SessionModel | undefined;
  sessionKey: string;
  refFor: (model: SessionModel) => string | null | Promise<string | null>;
  patcher: SessionModelPatcher;
}): Promise<SessionModelPatchResult> {
  if (!p.model) return { ok: true };
  let ref: string | null;
  try {
    ref = await p.refFor(p.model);
  } catch {
    return REFUSED;
  }
  const parts = ref === null ? null : splitModelRef(ref);
  if (!parts) return REFUSED;
  return p.patcher.patch(p.sessionKey, { provider: parts.providerId, modelId: parts.modelId });
}
