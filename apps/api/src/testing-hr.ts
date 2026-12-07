import type { TestClient, TestStack } from "./testing";
import { type AiStack, startAiStack } from "./testing-ai";
import { invite } from "./testing-workzone";

/**
 * Phase 07.19 test harness (ADR-0054): an API stack for the HR area and helpers that drive it through the REST API as
 * a signed-in member. Every name, email and amount here is fictional (spec principle: never a real person or salary in
 * the repository).
 */

export type HrStack = AiStack;

type Json = Record<string, unknown>;
type Res = { status: number; body: Json | null };

/** `startAiStack` (the mock model, the in-process fake) with `env` overrides. */
export function startHrStack(env: Record<string, string> = {}): Promise<HrStack> {
  return startAiStack({ env });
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
