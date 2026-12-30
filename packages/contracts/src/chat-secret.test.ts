import { expect, it } from "vitest";
import { hasChatSecret, removeChatSecrets, withoutChatSecrets } from "./chat-secret";

const key = `sk-${"x".repeat(20)}`;
it("refuses the exact boundary on every retry but permits PII, short text, and attachment-only messages", () => {
  for (const text of ["", key.slice(0, -1), "4111 1111 1111 1111", "team@example.test", "+34612345678"])
    expect(hasChatSecret(text)).toBe(false);
  for (const text of [key, key, `At the end\n${key}`, `🔑${key}`, `@channel ${key}`])
    expect(hasChatSecret(text)).toBe(true);
});
it("removes only local detector ranges without splitting Unicode or sending", () => {
  expect(removeChatSecrets(`🌱 ${key} before\n${key} after team@example.test`)).toBe(
    "🌱  before\n after team@example.test",
  );
  expect(removeChatSecrets("hello")).toBe("hello");
});

it("checks newlines and tabs in pasted JSON with the same secret rules and exact removal offsets", () => {
  const clean = JSON.stringify({ note: "🌿\n\n\tteam@example.test" });
  const draft = JSON.stringify({ note: `🌿\n${key}\n${key}\tteam@example.test` });
  expect(hasChatSecret(clean)).toBe(false);
  expect(hasChatSecret(draft)).toBe(true);
  expect(removeChatSecrets(draft) === clean).toBe(true);
  const mixed = `${key} ${draft} ${key}`;
  expect(removeChatSecrets(mixed) === ` ${clean} `).toBe(true);
});

it("leaves no secret in a text for a prompt, and never an empty one", () => {
  expect(withoutChatSecrets("hello")).toBe("hello");
  expect(withoutChatSecrets(`The key is ${key}`)).toBe("The key is");
  expect(withoutChatSecrets(key)).toBe("[removed]");
});
