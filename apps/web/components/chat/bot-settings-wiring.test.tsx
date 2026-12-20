import { expect, it } from "vitest";
import { botSettingsKey, settingsPending } from "@/lib/bot-settings-queries";

it("scopes settings per conversation and clears pending when the next turn starts", () => {
  expect(botSettingsKey("a")).not.toEqual(botSettingsKey("b"));
  expect(settingsPending(null, null)).toBe(false);
  expect(settingsPending("turn", "turn")).toBe(true);
  expect(settingsPending("turn", null)).toBe(false);
  expect(settingsPending("turn", "new-turn")).toBe(false);
});
