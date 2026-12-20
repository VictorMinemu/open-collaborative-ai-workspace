import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  CreateSignInProfile,
  ReplaceSignInProfile,
  ShareSignInProfile,
  SignInProfile,
  signInCreateAction,
} from "./signin-profile";

const fields = {
  alias: "Portal",
  origin: "https://BÜCHER.example:443",
  username: "synthetic",
  password: "fixture-one",
  expiresAt: "2030-01-02T12:00:00.000Z",
};
it("separates use-only recipients from owner fields and disallows implicit conversion", async () => {
  const a = CreateSignInProfile.parse({ ...fields, kind: "personal" });
  expect(a.origin).toBe("https://xn--bcher-kva.example");
  const id = randomUUID();
  for (const input of [
    { kind: "personal", recipientIds: [id] },
    { kind: "shared" },
    { kind: "shared", recipientIds: [] },
    { kind: "shared", recipientIds: [id, id] },
    { kind: "personal", agentIds: [] },
    { kind: "personal", alias: "\u202eTest" },
  ]) {
    expect(CreateSignInProfile.safeParse({ ...fields, ...input }).success).toBe(false);
  }
  const shared = CreateSignInProfile.parse({ ...fields, kind: "shared", recipientIds: [id] });
  expect(await signInCreateAction(a)).not.toEqual(await signInCreateAction(shared));
  expect(await signInCreateAction(a)).toEqual(await signInCreateAction({ ...a, password: "fixture-two" }));
  expect(ReplaceSignInProfile.safeParse({ ...fields, kind: "shared", expectedRevision: 1 }).success).toBe(
    false,
  );
  expect(ShareSignInProfile.safeParse({ recipientIds: [id], expectedRevision: 1 }).success).toBe(true);
  const useOnly = {
    id,
    access: "recipient",
    alias: a.alias,
    origin: a.origin,
    revision: 1,
    expiresAt: a.expiresAt,
    status: "available",
  };
  expect(SignInProfile.safeParse(useOnly).success).toBe(true);
  expect(SignInProfile.encode(SignInProfile.parse(useOnly))).toEqual(useOnly);
  for (const key of ["ownerId", "recipientIds", "username", "password", "factor", "secretId", "serviceId"]) {
    expect(SignInProfile.safeParse({ ...useOnly, [key]: id }).success).toBe(false);
  }
});
