import { expect, it } from "vitest";
import { messageRows, panelRows, readWidget } from "./chat-widget";
import { applyWidgetUpdate, WidgetPanel } from "./widget-panel";

const first = { type: "chart", series: "revenue", kind: "line", id: "plot" };
const panel = {
  source: "panel",
  title: "Revenue",
  series: [{ id: "revenue", points: ["Jan 8", "Feb 10"] }],
  blocks: [first, { type: "scenario", id: "whatif", series: "revenue" }],
};
const read = (o: unknown) => readWidget(`\x60\x60\x60ocw-widget\n${JSON.stringify(o)}\n\x60\x60\x60`);
it("validates references and bounds all generated controls", () => {
  expect(read(panel)).toBeTruthy();
  for (const blocks of [
    [first, first],
    [{ ...first, series: "other" }],
    [{ ...first, onClick: "send" }],
    [{ ...first, url: "https://x.test" }],
    [{ type: "html", id: "a" }],
    Array.from({ length: 15 }, (_, i) => ({ ...first, id: `x${i}` })),
  ]) {
    expect(read({ ...panel, blocks })).toBeNull();
  }
  expect(read({ ...panel, series: [...panel.series, ...panel.series] })).toBeNull();
  expect(
    read({
      ...panel,
      blocks: [{ type: "columns", id: "cols", items: [first, { type: "tabs", id: "tab", items: [first] }] }],
    }),
  ).toBeNull();
});
it("patches only named blocks, keeping source bindings immutable", () => {
  const base = WidgetPanel.parse(panel);
  const edit = read({ source: "update", replace: [{ ...first, kind: "area" }], remove: ["whatif"] });
  if (edit?.source !== "update") throw Error("missing patch");
  expect(applyWidgetUpdate(base, edit)?.blocks).toEqual([{ ...first, kind: "area" }]);
  expect(applyWidgetUpdate(base, { ...edit, remove: ["ghost"] })).toBeNull();
  expect(read({ ...edit, series: [] })).toBeNull();
  expect(read({ source: "update" })).toBeNull();
  expect(base.blocks).toHaveLength(2);
});
it("supports the same dates in separate series while requiring distinct literal spans", () => {
  expect(
    panelRows("A: Jan 10, Feb 20. B: Jan 15, Feb 22.", [
      { id: "a", after: "A:", points: ["Jan 10", "Feb 20"] },
      { id: "b", after: "B:", points: ["Jan 15", "Feb 22"] },
    ])
      ?.get("a")
      ?.rows.map((r) => r.value),
  ).toEqual([10, 20]);
  expect(messageRows("Jan 10, Jan 13", ["Jan 10"])).toBeNull();
});
it("keeps mail drafts inert and rejects header injection and untrusted field names", () => {
  const draft = { to: "a@example.test", subject: "Meeting", body: "Morning,\nFriday works." };
  const mail = { source: "mail", drafts: [draft] };
  expect(read(mail)).toEqual(mail);
  for (const patch of [
    { to: "bob@example.test?bcc=mallory" },
    { subject: "test\nbcc: new" },
    { send: true },
    { body: " " },
    { from: "a" },
  ])
    expect(read({ ...mail, drafts: [{ ...draft, ...patch }] })).toBeNull();
});
