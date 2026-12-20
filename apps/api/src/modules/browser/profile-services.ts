import type { Core } from "../../core";

// This catalog is versioned in the release. Operators can only withdraw a reviewed handler.
// A saved address alone is never sufficient to authorize an operation.
const localFixture = {
  id: "ocw-signin-fixture",
  revision: 1,
  origin: "https://signin.ocw.test",
  clientId: "ocw-local-profile",
  operations: ["sign_in", "factor", "mail"] as const,
} as const;
export function reviewedService(env: Core["env"], origin: string) {
  return env.NODE_ENV === "test" &&
    env.OCW_SIGNIN_SERVICES === "local-fixture" &&
    env.OCW_SIGNIN_FIXTURE_ACCOUNT &&
    origin === localFixture.origin
    ? localFixture
    : null;
}
export function serviceBinding(env: Core["env"], origin: string) {
  const descriptor = reviewedService(env, origin);
  return { serviceId: descriptor?.id ?? "manual", serviceRevision: descriptor?.revision ?? 1 };
}
export function enabledService(
  env: Core["env"],
  p: { origin: string; serviceId: string; serviceRevision: number },
) {
  const d = reviewedService(env, p.origin);
  return d && d.id === p.serviceId && d.revision === p.serviceRevision ? d : null;
}
