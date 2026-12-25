import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { WidgetChart } from "./chart";

const rows = [
  { label: "January", value: -2 },
  { label: "February", value: 0 },
  { label: "March", value: 6 },
];

it("draws negative and positive bars from one zero baseline, preserving a real zero", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="bars" rows={rows} spanish={false} />);
  expect(html).toContain("left:0%;width:25%");
  expect(html).toContain("left:25%;width:0%");
  expect(html).toContain("left:25%;width:75%");
  expect(html).toContain("-2</dd>");
});

it("plots in input order and offers all line values as a native accessible table", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="line" rows={rows} spanish unit="h" />);
  expect(html).toContain('points="0,100 50,75 100,0"');
  expect(html).toContain("Ver datos");
  expect(html).toContain('scope="row"');
  expect(html).toContain("February");
  expect(html).toContain("0 h</td>");
});

it.each(["line", "bars"] as const)("keeps a flat %s series finite", (kind) => {
  const html = renderToStaticMarkup(
    <WidgetChart kind={kind} rows={rows.map((row) => ({ ...row, value: 0 }))} spanish={false} />,
  );
  expect(html).not.toMatch(/NaN|Infinity/);
});

it("does not infer a trend from a single value", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="line" rows={rows.slice(0, 1)} spanish={false} />);
  expect(html).not.toContain("<polyline");
  expect(html).toContain("January");
  expect(html).toContain("-2</dd>");
});

it.each(["table", "metrics", "line", "bars"] as const)(
  "keeps exact localized %s values and treats labels as text",
  (kind) => {
    const html = renderToStaticMarkup(
      <WidgetChart kind={kind} rows={[{ label: "<img>", value: 12123.45678 }, ...rows]} spanish unit="€" />,
    );
    expect(html).toContain("12.123,45678 €");
    expect(html).toContain("&lt;img&gt;");
    expect(html).not.toContain("<img");
  },
);
