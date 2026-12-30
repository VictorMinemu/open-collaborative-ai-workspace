import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PulseSummary } from "./pulse-settings";
import { preview, pulse, settings } from "./test-pulse";

const render = (view: typeof pulse) =>
  renderToStaticMarkup(
    <PulseSummary
      data={view}
      zone="America/Bogota"
      edit={() => {}}
      enable={() => {}}
      disable={() => {}}
      busy={false}
    />,
  );
it("keeps Off by default, shows shared spending and separates quiet checks from schedules", () => {
  const html = render(pulse);
  expect(html).toMatch(/<h2[^>]*>Pulse<\/h2>[\s\S]*<h3[^>]*>Daily pulse limit/);
  for (const label of [
    "Pulse",
    "Off",
    "Turn on",
    "Change settings",
    "Monday to Friday, 09:00–17:00, every hour (America/Bogota)",
    "No model is used",
    "Shared by your agents in this workspace",
    "Only checks that don’t use a model.",
    "Spent",
    "Reserved",
    "Daily pulse limit · USD",
    "Resets",
    "mock-1",
  ])
    expect(html).toContain(label);
  expect(html).not.toContain("Enable pulse");
  // What a check may cost stays one step away while nothing can be spent.
  expect(html).toMatch(/<details[^>]*><summary[^>]*>.*?Model and daily limit<\/summary>/);
  const enabled = render({
    ...pulse,
    enabled: true,
    version: 3,
    settings,
    next: preview.next,
    lastResult: "no_change",
    balance: { ...pulse.balance, dailyMicros: settings.dailyMicros, reservedMicros: 99, spentMicros: 111111 },
  });
  for (const label of [
    "Enabled",
    "Edit",
    "Turn off",
    "0.000099",
    "0.111111",
    "Next check",
    "Nothing changed",
    "America/Bogota",
    "follow-ups",
    "routines",
  ])
    expect(enabled).toContain(label);
});
it("never says it is free once there is a daily limit, and shows the cost", () => {
  const html = render({ ...pulse, balance: { ...pulse.balance, dailyMicros: 1000000 } });
  expect(html).toContain("Turn on");
  expect(html).not.toContain("No model is used");
  expect(html).not.toContain("<details");
});
it("explains unknown, unavailable, unfinalized and over-limit charges separately", () => {
  const balance = { ...pulse.balance, dailyMicros: 1 };
  expect(render({ ...pulse, balance })).toContain("The model’s maximum cost is unknown.");
  expect(render({ ...pulse, balance, model: null })).toContain("Model unavailable");
  expect(render({ ...pulse, balance, maximumMicros: 2 })).toContain(
    "This check would exceed your daily limit.",
  );
  expect(render({ ...pulse, balance: { ...balance, uncertain: true } })).toContain(
    "Waiting for a previous charge to be confirmed.",
  );
});
