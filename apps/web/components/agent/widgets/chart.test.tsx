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

const positive = rows.map((r, i) => ({ ...r, value: [12, 8, 4][i]! }));
const moreKinds = ["area", "donut", "funnel", "heatmap", "scatter", "waterfall", "progress"] as const;

it.each(moreKinds)("keeps label and value detail for 48 rows in %s", (kind) => {
  const values = Array.from({ length: 48 }, (_, i) => ({ label: `<row ${i}>`, value: i + 1 }));
  const html = renderToStaticMarkup(<WidgetChart kind={kind} rows={values} spanish unit="€" />);
  expect(html).toContain("&lt;row 47&gt;");
  expect(html).toContain("48 €");
  expect(html).not.toMatch(/<row |NaN|Infinity/);
});

it.each(moreKinds)("handles one zero, mixed signs and constant values in %s", (kind) => {
  for (const list of [[{ label: "Empty", value: 0 }], rows, rows.map((r) => ({ ...r, value: 1 }))]) {
    const html = renderToStaticMarkup(<WidgetChart kind={kind} rows={list} spanish={false} />);
    expect(html).toContain(list[0]!.label);
    expect(html).not.toMatch(/NaN|Infinity|width:-/);
  }
});
it("anchors area fill on zero and shares one scale between both series", () => {
  const html = renderToStaticMarkup(
    <WidgetChart
      kind="area"
      rows={positive}
      comparison={rows}
      spanish
      seriesLabel="Actual"
      comparisonLabel="Previo"
    />,
  );
  expect(html).toContain("<polygon");
  expect(html.match(/<polyline/g)).toHaveLength(2);
  expect(html).toContain("Actual");
  expect(html).toContain("Previo");
  expect(html).toContain("-2</td>");
  expect(html).toContain("stroke-dasharray");
});
it("aligns both sets of bars with one scale and includes the second value and label", () => {
  const html = renderToStaticMarkup(
    <WidgetChart
      kind="bars"
      rows={rows}
      comparison={positive.map((r) => ({ ...r, label: `Last ${r.label}` }))}
      spanish={false}
    />,
  );
  expect(html).toContain("Last March");
  expect(html).toContain("12");
  expect(html).toContain("width:42.857");
});
it("uses the paired series as numeric X for scatter and preserves nonuniform spacing", () => {
  const html = renderToStaticMarkup(
    <WidgetChart kind="scatter" rows={positive} comparison={rows} unit="€" comparisonUnit="h" spanish />,
  );
  expect(html).not.toContain("polyline");
  expect(html).toContain("left:25%;top:50%");
  expect(html).toContain("-2 h");
  expect(html).toContain("12 €");
  expect(html).toContain("Ver datos");
});
it("uses a single set of ordered slices and discloses number of combined small slices", () => {
  const many = Array.from({ length: 8 }, (_, i) => ({ label: `entry ${i}`, value: i + 1 }));
  const html = renderToStaticMarkup(<WidgetChart kind="donut" rows={many} spanish />);
  expect(html).toContain("Otros (3)");
  expect(html).toContain("36");
  expect(html).toContain("entry 0");
  expect(html).toContain("pathLength");
});
it.each(["donut", "funnel", "progress"] as const)(
  "falls back to the table instead of drawing negative %s quantities",
  (kind) => {
    const html = renderToStaticMarkup(<WidgetChart kind={kind} rows={rows} spanish />);
    expect(html).toContain("<table");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<details");
  },
);
it("uses individual goals and preserves over-performance without overflowing", () => {
  const html = renderToStaticMarkup(
    <WidgetChart
      kind="progress"
      rows={positive}
      comparison={positive.map((r) => ({ ...r, value: 10 }))}
      spanish
    />,
  );
  expect(html).toContain("120");
  expect(html).toContain("width:100%");
  expect(html).toContain("width:40%");
});
it("respects the order of funnel stages", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="funnel" rows={positive} spanish />);
  expect(html.indexOf("January")).toBeLessThan(html.indexOf("February"));
  expect(html).toContain("width:33.333");
});
it("shows heat cells with the source labels and signed values intact", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="heatmap" rows={rows} spanish />);
  expect(html).toContain("-2");
  expect(html).toContain("opacity:");
});
it("shows cumulative signed deltas and the net total in the waterfall", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="waterfall" rows={rows} unit="h" spanish />);
  expect(html).toContain("Acumulado");
  expect(html).toContain("Total");
  expect(html).toContain("4 h");
  expect(html).toContain("-2 h");
});
it("does not silently misalign a partial comparison", () => {
  const html = renderToStaticMarkup(
    <WidgetChart kind="line" rows={rows} comparison={positive.slice(0, 2)} spanish />,
  );
  expect(html).not.toContain("<polyline");
  expect(html).toContain("series");
});

it("keeps a single horizontal label for a constant scatter axis", () => {
  const html = renderToStaticMarkup(
    <WidgetChart
      kind="scatter"
      rows={positive}
      comparison={rows.map((r) => ({ ...r, value: 2 }))}
      unit="€"
      comparisonUnit="h"
      spanish
    />,
  );
  expect(html.split("<details")[0]?.match(/>2 h</g)).toHaveLength(1);
});
it("preserves both sets of units as a table when the chart would compare incompatible measures", () => {
  const html = renderToStaticMarkup(
    <WidgetChart kind="bars" rows={positive} comparison={rows} unit="€" comparisonUnit="h" spanish />,
  );
  expect(html).toContain("<table");
  expect(html).toContain("-2 h");
  expect(html).toContain("12 €");
});
it("keeps nonpositive targets in the data and avoids dividing by zero", () => {
  const html = renderToStaticMarkup(
    <WidgetChart kind="progress" rows={positive} comparison={rows} spanish />,
  );
  expect(html).toContain("<table");
  expect(html).not.toMatch(/NaN|Infinity/);
});
it("shows the default progress target when no unit is specified", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="progress" rows={positive} spanish />);
  expect(html).toContain("/ 100");
});
it("allows keyboard exploration of paired line values with a single range", () => {
  const html = renderToStaticMarkup(<WidgetChart kind="line" rows={positive} comparison={rows} spanish />);
  expect(html).toContain('type="range"');
  expect(html).toContain('aria-valuetext="January · 12 / -2"');
});
