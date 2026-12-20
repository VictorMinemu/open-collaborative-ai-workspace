import { randomUUID } from "node:crypto";
import pg from "pg";
import { TEST_SETUP_TOKEN, TestClient, WEB_ORIGIN } from "./testing";
import { startAiStack, startFakeModel } from "./testing-ai";
import { ok } from "./testing-sandbox";

export function syntheticReview(baseUrl: string) {
  return {
    endpoint: `${baseUrl}/v1`,
    provider: "mock" as const,
    modelId: "mock-1",
    location: "synthetic" as const,
    processor: "Local text engine",
    retention: "No provider or proxy content logging.",
    basis: "Synthetic isolation test",
    validUntil: new Date(Date.now() + 3600000).toISOString(),
    providerStoresContent: false as const,
    proxyStoresContent: false as const,
    tracing: false as const,
  };
}

export async function startPrivateWorld(embeddingsUrl?: string) {
  const fake = await startFakeModel();
  const review = syntheticReview(fake.baseUrl);
  const stack = await startAiStack({
    fake,
    env: {
      OCW_INCOGNITO_REVIEWS: JSON.stringify([review]),
      ...(embeddingsUrl ? { OCW_EMBEDDINGS_URL: embeddingsUrl } : {}),
    },
  });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const user = new TestClient(stack.baseUrl);
  const setup = await ok(
    user.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Private trial",
      email: "private@example.test",
      password: "synthetic-password-long",
      orgName: "Test group",
    }),
  );
  const userId = (setup.user as { id: string }).id,
    organizationId = (setup.organization as { id: string }).id;
  const base = "/api/v1/me/incognito";
  const options = async () => await ok(user.request("GET", base));
  const control = (name: string, data: Record<string, unknown>) =>
    user.request("POST", `${base}/${name}`, data);
  async function open() {
    const choice = await options();
    return (await ok(control("open", { reviewId: choice.reviewId }), 201)) as {
      leaseId: string;
      openedAt: string;
      expiresAt: string;
      serverNow: string;
      state: string;
    };
  }
  const turn = (leaseId: string, text: string, requestId = randomUUID(), url = stack.baseUrl) =>
    fetch(`${url}${base}/turn`, {
      method: "POST",
      headers: { cookie: user.cookieHeader, "content-type": "application/json", origin: WEB_ORIGIN },
      body: JSON.stringify({ leaseId, requestId, dialogue: [{ role: "user", text }] }),
    });
  const attempts = async (id: string) =>
    (
      await su.query(
        "select state,coverage,ordinal from app.usage_attempts where producer='private' and execution_key=$1 order by ordinal",
        [id],
      )
    ).rows;
  return {
    stack,
    su,
    user,
    userId,
    organizationId,
    review,
    options,
    control,
    open,
    turn,
    attempts,
    fake,
    base,
    async stop() {
      await su.end();
      await stack.stop();
      await fake.stop();
    },
  };
}
