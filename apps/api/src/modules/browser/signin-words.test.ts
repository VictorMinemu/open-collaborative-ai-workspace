import type { BrowserSignInStep, StoredSignInStep } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { askedOf, cardText, kindOf, stepAfter } from "./signin-words";

/** ADR-0188: what the platform makes of the bot's description. Pure. */

describe("the bot's words on a card that asks for a password", () => {
  it("are shown as written, in any language", () => {
    for (const text of [
      "Your TikTok password",
      "Código de 6 dígitos que te hemos enviado al +34 ••• 42",
      "パスワード",
      "Ask at id.tiktok.com",
      "Sent to v•••@gmail.com",
      "Step 2. Then the code",
    ])
      expect(cardText(text, "www.tiktok.com"), text).toBe(text);
  });

  it("may not name another site, however it is spelled", () => {
    for (const text of [
      "Your bank.com password",
      "Sign in to https://accounts.google.com first",
      "Use your ｇｏｏｇｌｅ．ｃｏｍ password",
      "google。com password",
      "goo\u200bgle.com password",
      "tiktok.com.evil.io",
    ])
      expect(cardText(text, "www.tiktok.com"), text).toBeNull();
  });

  it("carry nothing that hides or turns the text around it, and are something", () => {
    expect(cardText("Password\u202e drow\n\n ssap", "a.test")).toBe("Password drow ssap");
    expect(cardText("\u200b\u2066 \n", "a.test")).toBeNull();
  });
});

describe("a step", () => {
  const f = (...kinds: string[]) => kinds.map((kind) => ({ kind })) as { kind: "text" }[];

  it("is named by its fields alone", () => {
    expect(kindOf(f())).toBe("choice");
    expect(kindOf(f("username"))).toBe("identifier");
    expect(kindOf(f("text"))).toBe("identifier");
    expect(kindOf(f("username", "password"))).toBe("credentials");
    expect(kindOf(f("password"))).toBe("password");
    expect(kindOf(f("username", "code"))).toBe("code");
  });

  const step = (over: Partial<BrowserSignInStep> = {}) =>
    ({ origin: "https://a.test", fields: [], options: [], ...over }) as unknown as BrowserSignInStep;
  const field = (kind: string, page: string, label = "x") =>
    [{ id: kind, kind, page, label, secret: false }] as unknown as BrowserSignInStep["fields"];

  it("is the same question when the site's words are, whatever the bot calls it this time", () => {
    const one = step({ fields: field("password", "Password", "Your password") });
    expect(askedOf(one)).toBe(askedOf(step({ fields: field("password", "Password", "Tu contraseña") })));
    expect(askedOf(one)).not.toBe(askedOf(step({ fields: field("password", "Memorable word") })));
    expect(askedOf(one)).not.toBe(askedOf({ ...one, origin: "https://b.test" }));
  });

  it("keeps from the one before only what belongs to the sign-in", () => {
    const before = {
      ...step({ fields: field("password", "Password"), message: "Wrong", refused: true }),
      kind: "password",
      plan: "p",
      given: ["username"],
      byHand: true,
      answered: { stepNo: 1, kind: "password", asked: "q" },
    } as unknown as StoredSignInStep;
    const next = stepAfter(before, { kind: "none", origin: "https://a.test", secure: true });
    expect(next).toMatchObject({ kind: "none", fields: [], message: null, refused: false });
    expect(next).toMatchObject({ given: ["username"], byHand: true });
    expect(next).not.toHaveProperty("plan");
    expect(next).not.toHaveProperty("answered");
  });
});
