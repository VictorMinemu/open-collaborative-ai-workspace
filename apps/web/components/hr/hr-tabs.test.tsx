import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NAV_ITEMS } from "@/components/shell/nav";
import { firstHrTab, HrTabs, hrTabsFor } from "./hr-tabs";

/** 07.19 (D-01, D-31): the HR area's tabs mirror `GET /hr/access`; every route still decides server-side. */

const none = { manager: false, operator: false };

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const links = (html: string) => [...html.matchAll(/<a [^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);

describe("HR in the nav", () => {
  it("is shown to hr.read holders, right before Settings", () => {
    const hr = NAV_ITEMS.find((i) => i.id === "hr");
    expect(hr).toMatchObject({ label: "HR", href: "/hr", permission: "hr.read" });
    const ids = NAV_ITEMS.map((i) => i.id);
    expect(ids.indexOf("hr")).toBe(ids.indexOf("settings") - 1);
  });
});

describe("hrTabsFor", () => {
  it("managers: Month, People, Time, Absences, Settings, My HR", () => {
    expect(hrTabsFor({ ...none, manager: true }).map((t) => t.label)).toEqual([
      "Month",
      "People",
      "Time",
      "Absences",
      "Settings",
      "My HR",
    ]);
    expect(hrTabsFor({ ...none, manager: true }).map((t) => t.href)).toEqual([
      "/hr/month",
      "/hr/people",
      "/hr/time",
      "/hr/absences",
      "/hr/settings",
      "/hr/me",
    ]);
  });

  it("route operators: My payouts, My HR", () => {
    expect(hrTabsFor({ ...none, operator: true }).map((t) => t.label)).toEqual(["My payouts", "My HR"]);
  });

  it("a manager who also pays a route gets My payouts too", () => {
    expect(hrTabsFor({ manager: true, operator: true }).map((t) => t.id)).toEqual([
      "month",
      "people",
      "time",
      "absences",
      "settings",
      "payouts",
      "me",
    ]);
  });

  it("everyone else: My HR only", () => {
    expect(hrTabsFor(none).map((t) => t.label)).toEqual(["My HR"]);
  });
});

describe("firstHrTab", () => {
  it("sends managers to the month, or to Settings while HR is not set up", () => {
    expect(firstHrTab({ ...none, manager: true, setUp: true })).toBe("/hr/month");
    expect(firstHrTab({ ...none, manager: true, setUp: false })).toBe("/hr/settings");
  });

  it("sends operators to their payouts and everyone else to My HR", () => {
    expect(firstHrTab({ ...none, operator: true, setUp: true })).toBe("/hr/payouts");
    expect(firstHrTab({ ...none, setUp: true })).toBe("/hr/me");
    expect(firstHrTab({ ...none, setUp: false })).toBe("/hr/me");
  });
});

describe("HrTabs", () => {
  it("renders plain labelled links in a nav, the current one marked", () => {
    const html = renderToStaticMarkup(<HrTabs access={{ ...none, manager: true }} pathname="/hr/settings" />);
    expect(html).toMatch(/^<nav[^>]*aria-label="HR sections"/);
    const all = links(html);
    expect(all.map(text)).toEqual(["Month", "People", "Time", "Absences", "Settings", "My HR"]);
    expect(all.filter((a) => a.includes('aria-current="page"')).map(text)).toEqual(["Settings"]);
    expect(all[0]).toContain('href="/hr/month"');
    // 44 px targets; the row scrolls on its own, never the page.
    for (const a of all) expect(a).toContain("min-h-11");
    expect(html).toContain("overflow-x-auto");
  });

  it("marks a nested page's tab as current", () => {
    const html = renderToStaticMarkup(
      <HrTabs access={{ ...none, manager: true }} pathname="/hr/people/abc" />,
    );
    const current = links(html).filter((a) => a.includes('aria-current="page"'));
    expect(current.map(text)).toEqual(["People"]);
  });

  it("marks Time and Absences as current on their pages", () => {
    for (const [pathname, label] of [
      ["/hr/time", "Time"],
      ["/hr/absences", "Absences"],
    ] as const) {
      const html = renderToStaticMarkup(<HrTabs access={{ ...none, manager: true }} pathname={pathname} />);
      const current = links(html).filter((a) => a.includes('aria-current="page"'));
      expect(current.map(text)).toEqual([label]);
    }
  });

  it("shows only My HR to someone without other access", () => {
    const html = renderToStaticMarkup(<HrTabs access={none} pathname="/hr/me" />);
    expect(links(html).map(text)).toEqual(["My HR"]);
  });
});
