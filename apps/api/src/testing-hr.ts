import type { FakeFxControl, FakeFxState } from "../../../infra/fake-model/fake-fx.mjs";
import type { TestClient, TestStack } from "./testing";
import { type AiStack, startAiStack, startFakeModel } from "./testing-ai";
import { invite } from "./testing-workzone";

/**
 * Phase 07.19 test harness (ADR-0054): an API stack for the HR area and helpers that drive it through the REST API as
 * a signed-in member. Every name, email and amount here is fictional (spec principle: never a real person or salary in
 * the repository).
 */

export type HrStack = AiStack;

type Json = Record<string, unknown>;
type Res = { status: number; body: Json | null };

/**
 * The FX env of an HR stack (07.19-09, D-07): both sources point at the fake FX mounted in the in-process fake model
 * (`/fx/...` on `fakePort`), reached through the egress guard as the test host `fake-fx` (merged with any caller
 * value). The caller's own `OCW_HR_FX_*` win; the host name is fixed.
 */
export function hrFxTestEnv(fakePort: string, env: Record<string, string> = {}): Record<string, string> {
  const hosts = (env.OCW_EGRESS_TEST_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h && !h.startsWith("fake-fx="));
  hosts.push("fake-fx=127.0.0.1");
  return {
    OCW_HR_FX_AIRWALLEX_URL: `http://fake-fx:${fakePort}/fx/airwallex/liveRate`,
    OCW_HR_FX_ECB_URL: `http://fake-fx:${fakePort}/fx/ecb/eurofxref-daily.xml`,
    ...env,
    OCW_EGRESS_TEST_HOSTS: hosts.join(","),
  };
}

/**
 * `startAiStack` (the mock model, the in-process fake) with `env` overrides and the FX sources on the same fake
 * (`hrFxTestEnv`): no HR test ever reaches Airwallex or the ECB.
 */
export async function startHrStack(env: Record<string, string> = {}): Promise<HrStack> {
  const fake = await startFakeModel();
  let stack: AiStack;
  try {
    stack = await startAiStack({ fake, env: hrFxTestEnv(new URL(fake.baseUrl).port, env) });
  } catch (err) {
    await fake.stop().catch(() => {});
    throw err;
  }
  const started = stack;
  return {
    ...started,
    async stop() {
      try {
        await started.stop();
      } finally {
        await fake.stop();
      }
    },
  };
}

/** Drives the stack's fake FX (`POST /fx/__control`): set the rates, fail a source, or `{ reset: true }`. */
export async function controlFakeFx(stack: HrStack, patch: FakeFxControl): Promise<FakeFxState> {
  const res = await fetch(`${stack.fake.baseUrl}/fx/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (res.status !== 200) throw new Error(`fake FX control failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as FakeFxState;
}

async function expectStatus(res: Promise<Res>, status: number, what: string): Promise<Json> {
  const r = await res;
  if (r.status !== status)
    throw new Error(`${what}: expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body ?? {};
}

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.|\.$/g, "");

/** An invited member of the admin's organization (fictional email derived from `name`). */
export function addMember(
  stack: TestStack,
  admin: TestClient,
  name: string,
  role: "standard" | "developer" | "lead" | "admin" = "standard",
): Promise<{ client: TestClient; userId: string }> {
  return invite(stack, admin, `${slug(name)}@example.test`, name, role);
}

/** `POST /hr/setup` (optionally with preset A); returns the settings view. */
export function setupHr(client: TestClient, preset?: "A"): Promise<Json> {
  return expectStatus(
    client.request("POST", "/api/v1/hr/setup", preset ? { preset } : {}),
    200,
    "POST /hr/setup",
  );
}

/** `POST /hr/pay-routes`: a direct EUR route by default. */
export function addRoute(client: TestClient, body: Json = {}): Promise<Json> {
  return expectStatus(
    client.request("POST", "/api/v1/hr/pay-routes", {
      name: "Direct EUR",
      kind: "direct",
      payCurrency: "EUR",
      payByDay: 28,
      ...body,
    }),
    200,
    "POST /hr/pay-routes",
  );
}

/** `POST /hr/people`: a person without an account starting on 2031-01-01 by default. */
export function addPerson(client: TestClient, body: Json = {}): Promise<Json> {
  return expectStatus(
    client.request("POST", "/api/v1/hr/people", {
      displayName: "Rowan Pike",
      startDate: "2031-01-01",
      ...body,
    }),
    200,
    "POST /hr/people",
  );
}

/** `POST /hr/people/:id/terms`: monthly EUR terms from 2031-01-01 by default. */
export function addTerms(client: TestClient, personId: string, body: Json = {}): Promise<Json> {
  return expectStatus(
    client.request("POST", `/api/v1/hr/people/${personId}/terms`, {
      effectiveFrom: "2031-01-01",
      basis: "monthly",
      amountMinor: 100_000,
      currency: "EUR",
      ...body,
    }),
    200,
    "POST /hr/people/:id/terms",
  );
}
