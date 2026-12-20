import { createHash } from "node:crypto";
import { catalogEntry, type ModelRef, PrivateOffer } from "@ocw/contracts";
import { modelProviders, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { PrivateReview } from "../../config/private-reviews";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import type { ModelGateway, ResolvedModel } from "./index";
import { anthropicBase } from "./registry";

export type PrivateInference = {
  offer: Extract<PrivateOffer, { available: true }>;
  resolved: ResolvedModel;
  reviewDeadline: number;
};

async function endpoint(core: Core, tx: Tx, review: PrivateReview) {
  if (review.provider === "mock") {
    if (
      core.env.NODE_ENV === "production" ||
      core.env.OCW_TEST_ROUTES !== "on" ||
      core.env.OCW_MODEL_PROVIDER !== "mock"
    )
      return null;
    return core.env.OCW_AI_MOCK_BASE_URL;
  }
  const [p] = await tx
    .select({ baseUrl: modelProviders.baseUrl })
    .from(modelProviders)
    .where(eq(modelProviders.provider, review.provider))
    .for("share")
    .limit(1);
  if (!p) return null;
  if (review.provider === "anthropic") return anthropicBase(p.baseUrl);
  return p.baseUrl ?? catalogEntry(review.provider)?.defaultBaseUrl ?? null;
}

/** An operator declaration identifies one exact wire destination. Neither an SDK
 * redirect nor a new default can move a private request to another processor. */
function privateTransport(core: Core, review: PrivateReview): typeof fetch {
  const path =
    review.provider === "openai"
      ? "/responses"
      : review.provider === "anthropic"
        ? "/messages"
        : "/chat/completions";
  const target = review.endpoint + path;
  const url = new URL(review.endpoint);
  const send =
    review.provider === "mock"
      ? fetch
      : egressFor(core.env).bound({
          requireHttps: true,
          ...(review.location === "self_hosted"
            ? { privateAllow: [`${url.hostname}:${url.port || "443"}`] }
            : {}),
          stream: { headersTimeoutMs: 15000, idleTimeoutMs: 30000 },
        });
  return async (input, init) => {
    const href = input instanceof Request ? input.url : String(input);
    if (init?.method !== "POST" || href !== target || Date.now() >= Date.parse(review.validUntil))
      throw new Error("Private inference unavailable");
    const result = await send(input, { ...init, redirect: "error", cache: "no-store" });
    if (result.redirected || (result.status >= 300 && result.status < 400)) {
      await result.body?.cancel();
      throw new Error("Private inference unavailable");
    }
    return result;
  };
}

export async function eligibleInference(
  core: Core,
  tx: Tx,
  requester: string,
  build: (core: Core, options: { fetch: typeof fetch }) => ModelGateway,
  now: Date,
  pin?: string,
): Promise<PrivateInference | null> {
  for (const review of core.env.OCW_INCOGNITO_REVIEWS) {
    const reviewId = createHash("sha256").update(JSON.stringify(review)).digest("hex");
    const reviewDeadline = Date.parse(review.validUntil);
    if ((pin && pin !== reviewId) || now.getTime() >= reviewDeadline) continue;
    if ((await endpoint(core, tx, review)) !== review.endpoint) continue;
    const ref: ModelRef =
      review.provider === "mock"
        ? { backend: "mock", provider: "mock", modelId: review.modelId }
        : { backend: "org_key", provider: review.provider, modelId: review.modelId };
    try {
      const resolved = await build(core, { fetch: privateTransport(core, review) }).resolve(
        tx,
        ref,
        requester,
      );
      const { processor, retention, location, modelId } = review;
      const offer = PrivateOffer.parse({
        available: true,
        processor,
        retention,
        location,
        model: modelId,
        reviewId,
      });
      if (offer.available) return { offer, resolved, reviewDeadline };
    } catch {
      // A current denial, missing key or invalid member disclosure disables this choice.
      if (pin) return null;
    }
  }
  return null;
}
