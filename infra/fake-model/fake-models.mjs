// The models each provider lists (ADR-0187), for the daily check: today's, and invented ones of the future, in the
// shapes the real services answer. Nothing here is a real key: a list answers to the key that asked for it.
//
//   GET  /v1/models               Anthropic (`anthropic-version`) or OpenAI, for a key that contains `future-models`
//                                 or one that was given its own answer
//   GET  /catalogue/models        the public catalogue (also `/openrouter/v1/models`, for an OpenRouter key)
//   GET  /backend-api/codex/models what a ChatGPT plan has (`client_version` is required, as there)
//   POST /__fake/model-lists      {"key": "…", "status"?: 503, "body"?: any}: the next answers of that key; the public
//                                 catalogue answers to the key "catalogue", the AI chats' fake ChatGPT sign-ins to
//                                 "plan". DELETE clears them.

const days = (n) => new Date(Date.now() - n * 86_400_000);
const unix = (date) => Math.floor(date.getTime() / 1000);
const yes = { supported: true };
const no = { supported: false };

/** Anthropic's own shape: it declares what each model takes. */
export function claudeModel(id, extra = {}) {
  const { images = true, released = 3, ...rest } = extra;
  return {
    type: "model",
    id,
    display_name: `Claude ${id.replace(/^claude-/u, "").replace(/^[a-z]/u, (c) => c.toUpperCase())}`,
    created_at: days(released).toISOString(),
    lifecycle: "active",
    deprecated_at: null,
    retires_at: null,
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    capabilities: {
      image_input: images ? yes : no,
      pdf_input: yes,
      thinking: { supported: true, types: { adaptive: yes, enabled: no } },
      effort: { supported: true, low: yes, medium: yes, high: yes, xhigh: yes, max: yes },
    },
    ...rest,
  };
}

/** OpenAI's own shape: an id and a date, and nothing about what it takes. */
export const gptModel = (id, released = 3) => ({
  id,
  object: "model",
  created: unix(days(released)),
  owned_by: "system",
});

/** The public catalogue's shape. */
export function catalogueModel(id, extra = {}) {
  const { inputs = ["text", "image", "file"], outputs = ["text"], released = 3, tools = true } = extra;
  return {
    id,
    name: `Fake: ${id.slice(id.indexOf("/") + 1)}`,
    created: unix(days(released)),
    context_length: 1_050_000,
    architecture: { modality: null, input_modalities: inputs, output_modalities: outputs },
    pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002" },
    top_provider: { context_length: 1_050_000, max_completion_tokens: 128_000 },
    supported_parameters: tools ? ["tools", "max_tokens", "reasoning"] : ["max_tokens"],
    reasoning: { supported_efforts: ["none", "low", "medium", "high", "xhigh"] },
    expiration_date: null,
  };
}

/** One model of a ChatGPT plan, as Codex reads it. */
export const planModel = (slug, extra = {}) => ({
  slug,
  display_name: slug.toUpperCase(),
  visibility: "list",
  input_modalities: ["text", "image"],
  context_window: 400_000,
  supported_reasoning_levels: ["low", "medium", "high"].map((effort) => ({ effort, description: "" })),
  ...extra,
});

export const FUTURE = {
  anthropic: () => ({
    data: [
      claudeModel("claude-opus-6"),
      claudeModel("claude-sonnet-6"),
      claudeModel("claude-textonly-1", { images: false }),
      claudeModel("claude-sonnet-5-5", { released: 100 }),
      claudeModel("claude-opus-5-5", { released: 100 }),
      claudeModel("claude-haiku-4-5-20251001", { released: 440 }),
    ],
    has_more: false,
    first_id: "claude-opus-6",
    last_id: "claude-haiku-4-5-20251001",
  }),
  openai: () => ({
    object: "list",
    data: [
      gptModel("gpt-7-sol"),
      gptModel("gpt-7.1-sol", 2),
      gptModel("gpt-7-sol-2027-01-02"),
      gptModel("gpt-7-blind"),
      gptModel("gpt-5", 500),
      gptModel("gpt-5-mini", 500),
      // None of these talks.
      gptModel("text-embedding-4-large"),
      gptModel("gpt-7-transcribe"),
      gptModel("gpt-realtime-3"),
      gptModel("gpt-image-3"),
      gptModel("gpt-7-tts"),
      gptModel("omni-moderation-latest"),
    ],
  }),
  catalogue: () => ({
    data: [
      catalogueModel("openai/gpt-7.1-sol"),
      catalogueModel("openai/gpt-7-blind", { inputs: ["text"] }),
      catalogueModel("anthropic/claude-opus-6"),
      catalogueModel("anthropic/claude-sonnet-5.5", { released: 100 }),
      catalogueModel("openai/gpt-7.1-sol:free"),
      catalogueModel("openai/gpt-image-3", { outputs: ["image", "text"], tools: false }),
    ],
  }),
  plan: () => ({
    models: [
      planModel("gpt-7-astra"),
      planModel("gpt-7-blind", { input_modalities: ["text"] }),
      planModel("gpt-6-astra"),
      planModel("gpt-5.6-terra"),
      planModel("gpt-5.6-luna"),
      planModel("gpt-5.5"),
      planModel("gpt-7-internal", { visibility: "hide" }),
    ],
  }),
};

const keyOf = (headers) =>
  headers["x-api-key"] ?? /^Bearer\s+(\S+)$/iu.exec(headers.authorization ?? "")?.[1] ?? "";

async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Handles the routes above; answers false (at once or later) for any other request. */
export function createFakeModelLists() {
  const answers = new Map();
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
    return true;
  };
  const answer = (res, key, usual) => {
    const own = answers.get(key);
    return send(res, own?.status ?? 200, own && "body" in own ? own.body : own?.status ? {} : usual());
  };

  const handle = async (req, res, url) => {
    const path = url.pathname;
    if (path === "/__fake/model-lists") {
      if (req.method === "DELETE") answers.clear();
      else {
        const { key, ...rest } = await bodyOf(req);
        if (typeof key !== "string" || !key) return send(res, 400, { error: { message: "key" } });
        answers.set(key, rest);
      }
      res.writeHead(204);
      res.end();
      return true;
    }
    if (req.method !== "GET") return false;
    if (path === "/catalogue/models" || path === "/openrouter/v1/models")
      return answer(res, "catalogue", FUTURE.catalogue);
    const sent = keyOf(req.headers);
    // Every fake ChatGPT sign-in of the AI chats (`fake-plan-…`) answers as the one key "plan", when it was given.
    const key = sent.startsWith("fake-plan-") && answers.has("plan") ? "plan" : sent;
    if (path === "/backend-api/codex/models") {
      if (!key) return send(res, 401, { detail: "Unauthorized" });
      if (!url.searchParams.get("client_version")) return send(res, 400, { detail: "client_version" });
      return answer(res, key, FUTURE.plan);
    }
    if (path === "/v1/models" && (answers.has(key) || key.includes("future-models")))
      return answer(res, key, req.headers["anthropic-version"] ? FUTURE.anthropic : FUTURE.openai);
    return false;
  };
  return Object.assign(handle, { set: (key, own) => answers.set(key, own), clear: () => answers.clear() });
}
