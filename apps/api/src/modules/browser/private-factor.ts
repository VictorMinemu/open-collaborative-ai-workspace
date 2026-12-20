import { createHash, timingSafeEqual } from "node:crypto";
import { Secret, TOTP } from "otpauth";
import type { Core } from "../../core";
import { reviewedService } from "./profile-services";

const origin = "https://signin.ocw.test" as const;
export function factorOrigin(env: Core["env"]) {
  return env.OCW_SIGNIN_FIXTURE_FACTOR && reviewedService(env, origin) ? origin : undefined;
}
function enrolled(reference: string, enrollment: string) {
  if (!/^[a-f0-9]{64}$/.test(reference) || !/^[a-f0-9]{40}$/.test(enrollment)) return false;
  const actual = createHash("sha256").update(enrollment).digest();
  try {
    return timingSafeEqual(actual, Buffer.from(reference, "hex"));
  } finally {
    actual.fill(0);
  }
}
export function configuredFactor(env: Core["env"], site: string, enrollment: string) {
  return factorOrigin(env) === site && enrolled(env.OCW_SIGNIN_FIXTURE_FACTOR ?? "", enrollment);
}

/** Validation belongs to the test service itself. It accepts only a person's
 * current response to its dedicated local authenticator. No generation,
 * external challenge forwarding, window search, or return of protected data. */
export function verifyPrivateFactor(p: {
  serviceId: string;
  revision: number;
  origin: string;
  currentUser: string;
  holder: string;
  state: string;
  alreadyChecked: boolean;
  now: number;
  deadline: number;
  enrollment: string;
  reference: string;
  answer: string;
}): boolean {
  if (
    p.serviceId !== "ocw-signin-fixture" ||
    p.revision !== 1 ||
    p.origin !== origin ||
    !p.currentUser ||
    p.currentUser !== p.holder ||
    p.state !== "checking_factor" ||
    p.alreadyChecked ||
    !Number.isSafeInteger(p.now) ||
    !Number.isSafeInteger(p.deadline) ||
    p.now >= p.deadline ||
    !/^\d{8}$/.test(p.answer) ||
    !enrolled(p.reference, p.enrollment)
  )
    return false;
  const secret = Secret.fromHex(p.enrollment);
  try {
    return (
      TOTP.validate({ token: p.answer, secret, digits: 8, period: 30, timestamp: p.now, window: 0 }) === 0
    );
  } finally {
    secret.bytes.fill(0);
  }
}
