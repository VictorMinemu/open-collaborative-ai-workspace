import type { BotChatSettingsView } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  canChooseEffort,
  choiceFor,
  effortChipLabel,
  factorText,
  factorWords,
  modelChipLabel,
} from "./chat-model";

const view: BotChatSettingsView = {
  agentId: "agent",
  defaultRef: "mock/mock-1",
  defaultLabel: "Basic",
  setting: null,
  effortEnabled: true,
  catalog: [
    {
      ref: "mock/mock-1",
      label: "Basic",
      providerLabel: "Mock",
      isDefault: true,
      reasoning: false,
      allowed: true,
      costFactor: null,
    },
    {
      ref: "mock/mock-2",
      label: "Reasoner",
      providerLabel: "Mock",
      isDefault: false,
      reasoning: true,
      allowed: true,
      costFactor: { basis: "prices", value: 3 },
    },
  ],
  auto: { cost: null, balanced: { basis: "prices", value: 1 }, smartest: null },
  current: { factor: { basis: "usage", value: 1.4 }, notAllowed: false },
};
it("keeps usage and list estimates distinct, including accessible names", () => {
  expect(factorText(view.current.factor)).toBe("×1.4");
  expect(factorWords(view.current.factor)).toBe("about 1.4 times the usual cost");
  expect(factorText({ basis: "prices", value: 3 })).toBe("≈ ×3");
  expect(factorWords({ basis: "prices", value: 3 })).toBe("estimated 3 times the usual cost");
  expect(factorText(null)).toBe("cost not known");
  expect(factorWords(null)).toBe("cost not known");
});
it("starts Balanced, hides unsupported effort and never pins a level to a model that cannot reason", () => {
  expect(modelChipLabel(view)).toBe("Automatic · Balanced");
  expect(effortChipLabel(view)).toBe("Thinking: Auto");
  expect(canChooseEffort(view)).toBe(true);
  const reason = {
    ...view,
    setting: { ...choiceFor(view, "fixed", "mock/mock-2"), effort: "high" as const },
  };
  expect(modelChipLabel(reason)).toBe("Reasoner");
  expect(effortChipLabel(reason)).toBe("Thinking: High");
  const fixed = { ...view, setting: choiceFor(reason, "fixed", "mock/mock-1") };
  expect(fixed.setting.effort).toBeNull();
  expect(canChooseEffort(fixed)).toBe(false);
  expect(choiceFor(reason, "auto", "cost")).toMatchObject({
    modelMode: "auto",
    autoPreference: "cost",
    modelRef: null,
    effort: "high",
  });
  expect(canChooseEffort({ ...view, effortEnabled: false })).toBe(false);
});
