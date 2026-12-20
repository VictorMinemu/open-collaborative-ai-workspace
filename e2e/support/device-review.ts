import type { APIRequestContext } from "@playwright/test";
import { PairingRequestView } from "../../packages/contracts/src/device-pairing";

type FixtureReview = {
  name: string;
  code: string;
  checksum: string;
  clientId?: "ocw-runtime" | "ocw-desktop";
  platform?: NodeJS.Platform;
};

export function reviewedFixtureRequest(raw: unknown, expected: FixtureReview) {
  const parsed = PairingRequestView.safeParse(raw);
  if (!parsed.success) return null;
  const { userCode, name, review, platform, expiresAt, runtimeVersion } = parsed.data;
  return userCode === expected.code &&
    name === expected.name &&
    platform === (expected.platform ?? process.platform) &&
    Date.parse(expiresAt) > Date.now() &&
    review?.intent === "new" &&
    review.clientId === (expected.clientId ?? "ocw-runtime") &&
    review.fingerprint === expected.checksum &&
    review.machine.name === name &&
    review.machine.platform === platform &&
    review.machine.runtimeVersion === runtimeVersion
    ? review
    : null;
}

/** Never pass through a redirect or an approval received for another guest. */
export async function approveFixtureRequest(
  owner: APIRequestContext,
  expected: FixtureReview,
  current: () => boolean = () => true,
) {
  if (!current()) return false;
  const { code: userCode, name } = expected;
  const lookup = await owner.post("/api/v1/devices/pairings/lookup", { data: { userCode }, maxRedirects: 0 });
  if (lookup.status() !== 200) return false;
  const review = reviewedFixtureRequest(await lookup.json(), expected);
  if (!review || !current()) return false;
  const approved = await owner.post("/api/v1/devices/pairings/approve", {
    data: { userCode, name, review },
    maxRedirects: 0,
  });
  return approved.status() === 200 && (await approved.json())?.ok === true;
}
