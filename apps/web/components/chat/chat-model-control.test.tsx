import type { BotChatSettingsView } from "@ocw/contracts";
import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { ChatModelControl, ModelOptions } from "./chat-model-control";
import { EffortChip } from "./effort-chip";

const view: BotChatSettingsView = {
  agentId: "a",
  defaultRef: "fake/a",
  defaultLabel: "A",
  setting: null,
  effortEnabled: true,
  catalog: [
    {
      ref: "fake/a",
      label: "A",
      providerLabel: "Fake",
      isDefault: true,
      reasoning: false,
      allowed: true,
      costFactor: null,
    },
    {
      ref: "fake/b",
      label: "B",
      providerLabel: "Fake",
      isDefault: false,
      reasoning: true,
      allowed: true,
      costFactor: { value: 1.4, basis: "usage" },
    },
  ],
  auto: { cost: { value: 0.6, basis: "prices" }, balanced: null, smartest: null },
  current: { factor: null, notAllowed: false },
};
const controls = { view, agentName: "Nova", save: () => {} };
it("labels Automatic, shows all choices with their basis, and marks pending changes", () => {
  const trigger = render(<ChatModelControl {...controls} pending />);
  for (const part of [
    'data-mode="auto"',
    'data-pref="balanced"',
    "Automatic · Balanced",
    "Applies to the next answer",
  ])
    expect(trigger).toContain(part);
  expect(trigger).toContain('aria-label="Model: Automatic · Balanced, cost not known"');
  expect(trigger).not.toContain('data-testid="chat-model-factor"');
  expect(trigger.replace(/<[^>]*>/g, "")).not.toContain("Automatic ·");
  expect(trigger.replace(/<[^>]*>/g, "")).toContain("Balanced");
  const rows = render(<ModelOptions {...controls} />);
  for (const part of [
    "Cheapest",
    "Balanced",
    "Smartest",
    "Always use",
    "Default",
    "Fake",
    "cost not known",
    "≈ ×0.6",
    "×1.4",
    'data-basis="usage"',
  ])
    expect(rows).toContain(part);
  expect(render(<EffortChip {...controls} />)).toContain("How much to think: Auto");
  expect(render(<EffortChip {...controls} view={{ ...view, catalog: [view.catalog[0]!] }} />)).toBe("");
});
it("preserves a removed choice as disabled, showing its replacement", () => {
  const stale = {
    ...view,
    current: { factor: null, notAllowed: true },
    setting: {
      modelMode: "fixed" as const,
      modelRef: "fake/old",
      autoPreference: "balanced" as const,
      effort: null,
    },
  };
  const rows = render(<ModelOptions {...controls} view={stale} />);
  expect(rows).toContain("No longer allowed. Nova uses A instead.");
  expect(rows).toContain('aria-disabled="true"');
});

it("keeps factor and effort names visible on narrow pages and abbreviates only a narrow dock", () => {
  const priced: BotChatSettingsView = {
    ...view,
    current: { factor: { value: 1.4, basis: "usage" }, notAllowed: false },
  };
  const page = render(
    <>
      <ChatModelControl {...controls} view={priced} />
      <EffortChip {...controls} />
    </>,
  );
  const dock = render(
    <>
      <ChatModelControl {...controls} view={priced} dock />
      <EffortChip {...controls} dock />
    </>,
  );
  expect(page).toContain('data-testid="chat-model-factor"');
  expect(page).toContain("×1.4");
  expect(page).not.toContain("hidden @min-[26rem]:inline");
  expect(dock.match(/hidden @min-\[26rem\]:inline/gu)).toHaveLength(2);
});
