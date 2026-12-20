import { expect, it } from "vitest";
import { signInState, validateSignIn } from "./sign-in-state";

it("focuses the first invalid field and clears both fields on every terminal outcome", () => {
  expect(validateSignIn("bad", "")).toEqual({ focus: "email" });
  expect(validateSignIn(" me@example.test ", "")).toEqual({ focus: "password" });
  expect(validateSignIn(" me@example.test ", "  password ")).toEqual({
    input: { email: "me@example.test", password: "  password " },
  });
  for (const terminal of ["inactive", "rejected", "accepted", "offline", "cancelled"] as const) {
    expect(signInState(terminal)).toMatchObject({ email: "", password: "", submitting: false });
  }
});
