import { miniAppSample } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProposedChange } from "./confirm-change";
import { memberViewerFragment } from "./mini-app-frame";
import { PanelStatus } from "./mini-app-panel";

it("names the trusted destination, visible values, audience and prior version outside the frame", () => {
  const sample = miniAppSample(0),
    projection = sample.collections[0]!,
    row = sample.pages.visits!.rows[0]!;
  const html = renderToStaticMarkup(
    <ProposedChange
      kind="page"
      projection={projection}
      title="Visit planning"
      audience="Shared with your team"
      change={{
        op: "ocw.db.update",
        alias: projection.alias,
        id: row.id,
        version: 2,
        values: { report: "<b>Ready</b>", priority: 3 },
        unset: ["status"],
      }}
    />,
  );
  for (const text of [
    "Inspections",
    "Visit planning",
    "Shared with your team",
    "Pre-report",
    "&lt;b&gt;Ready&lt;/b&gt;",
    "Status",
    "Clear value",
    "Version 2",
    "Save changes",
  ])
    expect(html).toContain(text);
  expect(html).not.toMatch(/iframe|<b>Ready|West annex/);
  const form = miniAppSample(1);
  const submit = renderToStaticMarkup(
    <ProposedChange
      kind="form"
      projection={form.collections[0]!}
      title="Contact us"
      audience="Recipients"
      change={{ op: "ocw.db.create", alias: "contact", values: { message: "Delivery delayed" } }}
    />,
  );
  expect(submit).toContain("Submit form");
  expect(submit).toContain("Delivery delayed");
});
it("clears personal text on authority loss, marks conflict, quota and version changes, and requires deliberate retries", () => {
  for (const [reason, copy] of [
    ["unavailable", "This app is unavailable."],
    ["offline", "Connection lost. Reconnect to open the app again."],
    ["changed", "A new version is available."],
    ["quota", "This change exceeds the app limit."],
    ["conflict", "Someone saved changes first."],
  ] as const) {
    const html = renderToStaticMarkup(<PanelStatus reason={reason} retry={() => {}} />);
    expect(html).toContain(copy);
    expect(html).not.toMatch(/iframe|Pre-report|West annex/);
  }
});

it("selects the desktop fragment only for the top-level installed login document", () => {
  const id = "ba696cdc-c742-43bf-abc9-1edc793f6671";
  const origin = "ocw-app://workspace";
  const login = { origin, href: `${origin}/login` };
  expect(memberViewerFragment(login, true, true, id)).toBe(`#desktop.${id}`);
  expect(
    memberViewerFragment(
      { origin: "https://workspace.example", href: "https://workspace.example/apps" },
      true,
      false,
      id,
    ),
  ).toBe(`#member.${id}`);
  expect(memberViewerFragment(login, false, true, id)).toBeNull();
  expect(memberViewerFragment(login, true, false, id)).toBeNull();
  expect(memberViewerFragment(login, true, true, `${id}x`)).toBeNull();
  for (const href of [
    "ocw-app://other/login",
    "ocw-app://workspace:80/login",
    "ocw-app://user@workspace/login",
    `${origin}/login#host`,
    `${origin}/login/`,
    `${origin}/public`,
  ]) {
    expect(memberViewerFragment({ ...login, href }, true, true, id)).toBeNull();
  }
  expect(memberViewerFragment({ ...login, origin: "null" }, true, true, id)).toBeNull();
});
