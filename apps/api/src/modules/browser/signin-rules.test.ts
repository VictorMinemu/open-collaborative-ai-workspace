import type { BrowserSignInStep } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { rejectedBy, rememberOption } from "./signin-steps";

/** ADR-0152: the two readings of a page the platform acts on by itself. Pure. */
const step = (p: Partial<BrowserSignInStep>): BrowserSignInStep => ({
  kind: "none",
  origin: "https://id.acme.test",
  secure: true,
  fields: [],
  options: [],
  error: null,
  hint: null,
  number: null,
  captcha: false,
  confirm: false,
  ...p,
});
const asks = (hint: string, options: string[], p: Partial<BrowserSignInStep> = {}) =>
  step({
    kind: "choice",
    confirm: true,
    hint,
    options: options.map((label, i) => ({ id: `o${i + 1}`, label })),
    ...p,
  });
const HERE = ["id.acme.test"];

describe("“stay signed in?” is the only question answered for the person", () => {
  it("yes to that very question, where they just typed", () => {
    for (const [hint, options, yes] of [
      [
        "Stay signed in?. Do this to reduce the number of times you are asked to sign in.",
        ["No", "Yes"],
        "Yes",
      ],
      ["Trust this device?", ["Trust", "Don't trust"], "Trust"],
      ["¿Mantener la sesión iniciada?", ["No", "Sí"], "Sí"],
      ["Keep me signed in on this computer", ["Not now", "Yes"], "Yes"],
    ] as const)
      expect(rememberOption(asks(hint, [...options]), HERE)?.label, hint).toBe(yes);
  });

  it("nothing else: a permission screen, who they are, a bare Continue, another address", () => {
    const no: BrowserSignInStep[] = [
      asks("Stay signed in wants to access your account", ["Cancel", "Continue"]),
      asks("Stay signed in? This app will read your files", ["No", "Allow"]),
      asks("Stay signed in?", ["Cancel", "Continue"]),
      asks("Stay signed in Inc. would like permission", ["No", "Yes"]),
      asks("Acme: stay signed in?", ["No", "Yes"]),
      asks("Trust this device to approve payments", ["No", "Trust"]),
      asks("Remember this device and turn off two-step verification", ["No", "Yes"]),
      asks("Trust this device? Was this you?", ["No", "Yes"]),
      asks("Stay signed in?", ["Yes", "Yes, always"], { confirm: false }),
      asks("Stay signed in?", ["No", "Yes"], { origin: "https://elsewhere.test" }),
    ];
    for (const s of no) expect(rememberOption(s, HERE), s.hint ?? "").toBeNull();
  });
});

describe("a refusal", () => {
  const field = (kind: "username" | "password" | "code", label: string = kind) => ({ id: kind, kind, label });
  const login = step({ kind: "credentials", fields: [field("username"), field("password")] });
  const password = step({ kind: "password", fields: [field("password")] });
  const code = step({ kind: "code", fields: [field("code")] });
  const name = step({ kind: "identifier", fields: [field("username")] });

  it("is the same question again, or the start again", () => {
    expect(rejectedBy(login, login)).toBe(true);
    expect(rejectedBy(password, name)).toBe(true);
    expect(rejectedBy(login, name)).toBe(true);
    expect(rejectedBy(code, login)).toBe(true);
    expect(rejectedBy(name, name)).toBe(true);
    // Or a page of its own that says so, at any address.
    const says = step({
      kind: "unknown",
      error: "Invalid username or password.",
      origin: "https://acme.test",
    });
    expect(rejectedBy(login, says)).toBe(true);
    expect(rejectedBy(login, { ...says, error: null })).toBe(false);
  });

  it("is not the next question", () => {
    expect(rejectedBy(name, password)).toBe(false);
    expect(rejectedBy(login, code)).toBe(false);
    expect(rejectedBy(code, password)).toBe(false);
    expect(
      rejectedBy(password, step({ kind: "password", fields: [field("password", "Memorable word")] })),
    ).toBe(false);
    expect(rejectedBy(login, { ...login, origin: "https://other.test" })).toBe(false);
  });
});
