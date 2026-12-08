import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ANA, providerRoute, spainRoute, text } from "./month-fixtures";
import { FUNDING_ROW_TEST_ID, fundingSentence, MonthRouteTable } from "./month-table";

/** 07.19-18 (D-05, D-11): one table per route, a subtotal row, the engine's breakdown behind a visible button. */
describe("MonthRouteTable", () => {
  const render = (route = providerRoute, expanded: string[] = []) =>
    renderToStaticMarkup(<MonthRouteTable route={route} defaultExpanded={expanded} />);

  it("captions the table with the route and its kind and closes it with a subtotal row", () => {
    const html = render();
    expect(text(html.match(/<caption[^>]*>([\s\S]*?)<\/caption>/)?.[1] ?? "")).toBe(
      "Provider · Via intermediary",
    );
    const foot = text(html.match(/<tfoot[^>]*>([\s\S]*?)<\/tfoot>/)?.[1] ?? "");
    expect(foot).toContain("Subtotal · 2 people");
    expect(foot).toContain("8,264.50 USD");
    const t = text(html);
    expect(t).toContain("Ana Ruiz");
    expect(t).toContain("4,200.00 USD");
    expect(t).toContain("Ben Ito");
    expect(t).toContain("4,064.50 USD");
  });

  it("gives every person a visible Show breakdown button, collapsed by default", () => {
    const html = render();
    const buttons = html.match(
      /<button[^>]*aria-expanded="false"[^>]*>[\s\S]*?Show breakdown[\s\S]*?<\/button>/g,
    );
    // A table row and a stacked phone row per person.
    expect(buttons?.length).toBe(4);
    expect(html).toMatch(/aria-controls="[^"]+"/);
    expect(text(html)).not.toContain("Monthly 4,000.00 USD");
  });

  it("reveals the engine's lines with their source when a row is expanded", () => {
    const html = render(providerRoute, [ANA]);
    expect(html).toMatch(/aria-expanded="true"[^>]*>[\s\S]*?Hide breakdown/);
    const t = text(html);
    expect(t).toContain("Monthly 4,000.00 USD");
    expect(t).toContain("From terms");
    expect(t).toContain("Bonus for 2026-12: year-end");
    expect(t).toContain("Adjustment");
    expect(t).toContain("200.00 USD");
  });

  it("names every source in words", () => {
    const html = renderToStaticMarkup(
      <MonthRouteTable route={spainRoute} defaultExpanded={[spainRoute.people[0]?.personId ?? ""]} />,
    );
    expect(text(html)).toContain("Invoice 1,540.00 EUR");
    expect(text(html)).toContain("Invoice");
    const ben = renderToStaticMarkup(
      <MonthRouteTable route={providerRoute} defaultExpanded={[providerRoute.people[1]?.personId ?? ""]} />,
    );
    expect(text(ben)).toContain("From inputs");
  });

  it("shows the funding in its own row, apart from the people's table", () => {
    const html = render();
    const tableEnd = html.lastIndexOf("</table>");
    const funding = html.indexOf(`data-testid="${FUNDING_ROW_TEST_ID}"`);
    expect(funding).toBeGreaterThan(tableEnd);
    const t = text(html.slice(funding));
    expect(t).toContain("Funding");
    expect(t).toContain("7,602.93 EUR counter-value + 38.01 EUR commission = 7,640.94 EUR");
    expect(t).toContain("8,264.50 USD × 0.919962 (USD/EUR, Airwallex 26 Dec 09:00) = 7,602.93 EUR");
  });

  it("writes the funding sentence from the API's numbers only", () => {
    expect(fundingSentence(providerRoute.funding ?? null)).toBe(
      "7,602.93 EUR counter-value + 38.01 EUR commission = 7,640.94 EUR",
    );
    expect(
      fundingSentence({
        currency: "EUR",
        counterValueMinor: 100000,
        commissionMinor: 0,
        totalMinor: 100000,
        quoteId: null,
        breakdown: [],
      }),
    ).toBe("1,000.00 EUR counter-value, no commission");
  });

  it("has no funding row for a route without funding", () => {
    expect(render(spainRoute)).not.toContain(FUNDING_ROW_TEST_ID);
  });

  it("stacks the rows on phones with 44 px buttons", () => {
    const html = render();
    expect(html).toMatch(/<ul[^>]*class="[^"]*sm:hidden/);
    const toggles = html.match(/<button[^>]*aria-expanded[^>]*>/g) ?? [];
    expect(toggles.length).toBe(4);
    for (const t of toggles) expect(t).toMatch(/class="[^"]*\bh-11\b/);
  });
});
