import type { HrSettings } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { calendarPatch, HrAgentLine, PayCalendarForm, SetupHrCard } from "./hr-settings";

/** 07.19 (D-04, D-29, D-32): Settings › set up HR with preset A and edit the pay run calendar. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const settings: HrSettings = {
  agentId: ID(1),
  timeZone: "Europe/Madrid",
  calcDay: 24,
  calcTime: "09:00",
  chaseDay: 29,
  chaseTime: "09:00",
  fxDeviationPercent: "5",
  managersConversationId: null,
  preset: "A",
  nextRunAt: "2026-12-24T08:00:00.000Z",
};

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

describe("SetupHrCard", () => {
  const html = renderToStaticMarkup(<SetupHrCard busy={false} error={null} onSetup={() => {}} />);

  it("explains what it does and offers preset A, checked", () => {
    const t = text(html);
    expect(t).toContain("Set up HR");
    expect(t).toContain("Creates the HR agent and the HR settings.");
    expect(t).toContain(
      "Use preset A (LatAm via provider in USD, Spain direct in EUR, pay run on the 24th)",
    );
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
  });

  it("has exactly one button, the primary Set up HR", () => {
    const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)];
    expect(buttons).toHaveLength(1);
    expect(text(buttons[0]?.[1] ?? "")).toBe("Set up HR");
  });

  it("shows the API's refusal inline", () => {
    const refused = renderToStaticMarkup(
      <SetupHrCard busy={false} error="No model is allowed for bots." onSetup={() => {}} />,
    );
    expect(refused).toMatch(/role="alert"[^>]*>No model is allowed for bots\./);
  });
});

describe("HrAgentLine", () => {
  it("names the agent by handle and links to its bot page", () => {
    const html = renderToStaticMarkup(<HrAgentLine agentId={ID(1)} handle="hr" />);
    expect(text(html)).toContain("HR agent: @hr");
    expect(html).toContain(`href="/bots/${ID(1)}"`);
  });

  it("says when the agent was removed", () => {
    const html = renderToStaticMarkup(<HrAgentLine agentId={null} handle={null} />);
    expect(text(html)).toContain("HR agent: removed.");
  });
});

describe("PayCalendarForm", () => {
  const html = renderToStaticMarkup(
    <PayCalendarForm settings={settings} saving={false} error={null} onSave={async () => settings} />,
  );

  it("labels every field", () => {
    expect(labelFor(html, "hr-calc-day")).toBe("Calculation day");
    expect(labelFor(html, "hr-calc-time")).toBe("Time");
    expect(labelFor(html, "hr-time-zone")).toBe("Time zone");
    expect(labelFor(html, "hr-chase-day")).toBe("Chase day");
    expect(html).toMatch(/<input[^>]*id="hr-calc-day"[^>]*value="24"/);
    expect(html).toMatch(/<input[^>]*id="hr-calc-time"[^>]*value="09:00"/);
    expect(html).toMatch(/<select[^>]*id="hr-time-zone"/);
    expect(html).toMatch(/<option value="Europe\/Madrid" selected="">/);
  });

  it("shows the next pay run in the organization's zone, read only", () => {
    expect(text(html)).toContain("Next pay run Thu 24 Dec 2026, 09:00");
  });

  it("has one Save button", () => {
    const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => text(m[1] ?? ""));
    expect(buttons).toEqual(["Save"]);
  });

  it("shows the API's message inline", () => {
    const refused = renderToStaticMarkup(
      <PayCalendarForm
        settings={settings}
        saving={false}
        error="calcDay: Too big: expected number to be <=28"
        onSave={async () => settings}
      />,
    );
    expect(refused).toMatch(/role="alert"[^>]*>calcDay: Too big: expected number to be &lt;=28/);
  });
});

describe("calendarPatch", () => {
  const draft = { calcDay: "24", calcTime: "09:00", timeZone: "Europe/Madrid", chaseDay: "29" };

  it("sends only what changed", () => {
    expect(calendarPatch(settings, draft)).toBeNull();
    expect(calendarPatch(settings, { ...draft, calcDay: "25" })).toEqual({ calcDay: 25 });
    expect(calendarPatch(settings, { ...draft, timeZone: "UTC", calcTime: "10:30" })).toEqual({
      timeZone: "UTC",
      calcTime: "10:30",
    });
  });

  it("passes a bad day to the API as typed, so its message is the one shown", () => {
    expect(calendarPatch(settings, { ...draft, calcDay: "31" })).toEqual({ calcDay: 31 });
    expect(calendarPatch(settings, { ...draft, calcDay: "" })).toEqual({ calcDay: 0 });
  });
});
