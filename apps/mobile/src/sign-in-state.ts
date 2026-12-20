import { Email, SignInRequest } from "../../../packages/contracts/src/identity";

export function validateSignIn(email: string, password: string) {
  const address = Email.safeParse(email.trim());
  if (!address.success) return { focus: "email" } as const;
  const input = SignInRequest.safeParse({ email: address.data, password });
  if (!input.success) return { focus: "password" } as const;
  return { input: input.data };
}
export type SignInStatus = "inactive" | "rejected" | "accepted" | "offline" | "cancelled";
export function signInState(status: SignInStatus) {
  return {
    email: "",
    password: "",
    submitting: false,
    error:
      status === "rejected"
        ? "Check your email and password."
        : status === "offline"
          ? "Can’t connect. Check your connection and try again."
          : null,
  };
}
