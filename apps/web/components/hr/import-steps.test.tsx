import type { HrImportParsed, HrImportPreview, HrImportPreviewResult } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type CheckState,
  checkImportFile,
  draftToMapping,
  emptyDraft,
  MapColumnsView,
  type MappingDraft,
  PreviewView,
  rowErrorText,
  StepHeader,
  TOO_LARGE_LINE,
  UploadStepView,
} from "./import-steps";

/** 07.21-16 (D-25, D-28, PD-12, PD-14): the import wizard's step views, rendered to static markup. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const labelFor = (html: string, id: string) =>
  text(html.match(new RegExp(`<label[^>]*for="${id}"[^>]*>([\\s\\S]*?)</label>`))?.[1] ?? "");

const selectOptions = (html: string, id: string) =>
  [
    ...(html.match(new RegExp(`<select[^>]*id="${id}"[^>]*>([\\s\\S]*?)</select>`))?.[1] ?? "").matchAll(
      /<option[^>]*>([\s\S]*?)<\/option>/g,
    ),
  ].map((m) => text(m[1] ?? ""));

const buttonTag = (html: string, label: string) =>
  [...html.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => text(b) === label) ??
  "";

const parsed: HrImportParsed = {
  importId: ID(1),
  source: "attachment",
  suggestedTemplateId: null,
  sheets: [
    {
      name: "People",
      headers: ["Name", "Start", "Team", "Salary", "Currency"],
      sample: [["Sample Person", "2019-03-01", "Design", "1180.00", "USD"]],
      rowCount: 1,
    },
    {
      name: "Monthly",
      headers: ["Employee", "Month", "Concept", "Amount"],
      sample: [
        ["Sample Person", "2019-04", "Salary", "1180.00"],
        ["Sample Person", "2019-04", "Bonus", "50.00"],
        ["Sample Person", "2019-05", "Salary", "1180.00"],
        ["Sample Person", "2019-06", "Salary", "1180.00"],
        ["Sample Person", "2019-07", "Salary", "1180.00"],
      ],
      rowCount: 9,
    },
  ],
};

const mapped: MappingDraft = {
  ...emptyDraft(),
  people: {
    sheet: "People",
    fields: { name: { column: "Name" }, startDate: { column: "Start" }, amount: { column: "Salary" } },
  },
  monthly: {
    sheet: "Monthly",
    fields: { person: "Employee", period: "Month", concept: "Concept", amount: "Amount" },
  },
  defaultCurrency: "USD",
};

const preview: HrImportPreview = {
  people: {
    create: [
      {
        key: "sample person",
        displayName: "Sample Person",
        status: "active",
        startDate: "2019-03-01",
        endDate: null,
        groupIds: [],
      },
    ],
    matched: [],
    unresolved: [],
  },
  terms: [
    {
      personKey: "sample person",
      effectiveFrom: "2019-03-01",
      basis: "monthly",
      amountMinor: 118000,
      currency: "USD",
      routeId: null,
    },
  ],
  periods: [
    {
      period: "2019-04",
      status: "import",
      lines: [
        {
          personKey: "sample person",
          kind: "base",
          concept: "Salary",
          amountMinor: 118000,
          currency: "USD",
          breakdown: "",
        },
        {
          personKey: "sample person",
          kind: "bonus",
          concept: "Bonus",
          amountMinor: 5000,
          currency: "USD",
          breakdown: "",
        },
      ],
      totals: { USD: 123000 },
    },
    { period: "2019-05", status: "skipped", reason: "period_exists", lines: [], totals: {} },
  ],
  concepts: [
    { value: "Bonus", kind: "bonus", rows: 1 },
    { value: "Salary", kind: "base", rows: 2 },
  ],
  errors: [{ sheet: 2, row: 14, code: "amount_invalid" }],
  counts: {
    create: 1,
    matched: 0,
    unresolved: 0,
    terms: 1,
    periods: 1,
    lines: 2,
    skippedPeriods: 1,
    errors: 1,
  },
};

const result: HrImportPreviewResult = {
  importId: ID(1),
  preview,
  previewHash: "a".repeat(64),
  explanation: "1 person to create, 0 matched, 0 waiting for your choice. 1 past month: April 2019.",
};

const noop = () => {};

describe("StepHeader", () => {
  it("names the step and its number, and marks the current one", () => {
    const html = renderToStaticMarkup(<StepHeader step={1} />);
    expect(text(html)).toContain("Step 2 of 4 · Match columns");
    expect(html).toContain('aria-current="step"');
    for (const s of ["Upload", "Match columns", "People", "Preview"]) expect(text(html)).toContain(s);
  });
});

describe("UploadStepView", () => {
  it("has a labelled .xlsx file input, the 5 MB limit and one Upload button", () => {
    const html = renderToStaticMarkup(
      <UploadStepView
        file={null}
        busy={false}
        progress={null}
        error={null}
        notice={null}
        onFile={noop}
        onUpload={noop}
      />,
    );
    expect(html).toMatch(/<input[^>]*type="file"[^>]*accept="\.xlsx[^"]*"/);
    expect(labelFor(html, "hr-import-file")).toBe("Excel workbook");
    expect(text(html)).toContain("Up to 5 MB");
    expect(buttonTag(html, "Upload")).not.toBe("");
  });

  it("a 6 MB file is refused before any upload", () => {
    const big = { name: "history.xlsx", size: 6 * 1024 * 1024 };
    expect(checkImportFile(big)).toBe(TOO_LARGE_LINE);
    expect(checkImportFile({ name: "history.xlsx", size: 1024 })).toBeNull();
    const html = renderToStaticMarkup(
      <UploadStepView
        file={big}
        busy={false}
        progress={null}
        error={checkImportFile(big)}
        notice={null}
        onFile={noop}
        onUpload={noop}
      />,
    );
    expect(text(html)).toContain("This file is larger than 5 MB.");
    expect(buttonTag(html, "Upload")).toContain('disabled=""');
  });

  it("shows progress while uploading", () => {
    const html = renderToStaticMarkup(
      <UploadStepView
        file={{ name: "history.xlsx", size: 1024 }}
        busy
        progress={0.42}
        error={null}
        notice={null}
        onFile={noop}
        onUpload={noop}
      />,
    );
    expect(html).toMatch(/<progress[^>]*value="42"/);
    expect(text(html)).toContain("Uploading… 42%");
  });
});

const check = (over: Partial<CheckState> = {}): CheckState => ({
  busy: false,
  fresh: true,
  concepts: [
    { value: "Bonus", kind: null, rows: 1 },
    { value: "Salary", kind: null, rows: 2 },
  ],
  errors: [],
  error: null,
  ...over,
});

function mapView(draft: MappingDraft, c: CheckState | null) {
  return renderToStaticMarkup(
    <MapColumnsView
      sheets={parsed.sheets}
      draft={draft}
      check={c}
      onChange={noop}
      onCheck={noop}
      onNext={noop}
      onBack={noop}
    />,
  );
}

describe("MapColumnsView", () => {
  it("per role a sheet select and one select per field with the sheet's headers and 'Not in this file'", () => {
    const html = mapView(mapped, null);
    expect(selectOptions(html, "hr-import-people-sheet")).toEqual(["No people sheet", "People", "Monthly"]);
    expect(selectOptions(html, "hr-import-monthly-sheet")).toEqual(["No monthly sheet", "People", "Monthly"]);
    expect(labelFor(html, "hr-import-people-name")).toBe("Name");
    expect(selectOptions(html, "hr-import-people-name")).toEqual([
      "Not in this file",
      "Name",
      "Start",
      "Team",
      "Salary",
      "Currency",
    ]);
    for (const [id, label] of [
      ["hr-import-people-startDate", "Start date"],
      ["hr-import-people-group", "Group"],
      ["hr-import-people-route", "Route"],
      ["hr-import-people-basis", "Basis"],
      ["hr-import-people-amount", "Amount"],
      ["hr-import-people-currency", "Currency"],
      ["hr-import-monthly-person", "Person"],
      ["hr-import-monthly-period", "Month"],
      ["hr-import-monthly-concept", "Concept"],
      ["hr-import-monthly-amount", "Amount"],
    ] as const)
      expect(labelFor(html, id)).toBe(label);
    expect(selectOptions(html, "hr-import-monthly-person")).toEqual([
      "Not in this file",
      "Employee",
      "Month",
      "Concept",
      "Amount",
    ]);
    expect(labelFor(html, "hr-import-decimal")).toBe("Decimal separator");
    expect(labelFor(html, "hr-import-currency")).toBe("Default currency");
  });

  it("shows up to 5 sample rows per sheet inside a horizontally scrolling box", () => {
    const html = mapView(mapped, null);
    const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/g)].map((m) => m[0]);
    const monthly = tables.find((t) => /<caption[^>]*>[^<]*Monthly/.test(t)) ?? "";
    expect(monthly.match(/<tr/g)?.length).toBe(6); // header + 5 samples
    expect(html).toContain("overflow-x-auto");
    expect(text(html)).toContain("9 rows");
  });

  it("Check columns fills the concept table; unmapped concepts say Choose and block Next", () => {
    const html = mapView(mapped, check());
    expect(buttonTag(html, "Check columns")).not.toBe("");
    expect(labelFor(html, "hr-import-concept-0")).toContain("Bonus");
    expect(selectOptions(html, "hr-import-concept-0")).toEqual([
      "Choose",
      "Base pay",
      "Bonus",
      "Deduction",
      "Adjustment",
      "Invoice",
      "Skip",
    ]);
    expect(buttonTag(html, "Next")).toContain('disabled=""');
  });

  it("Next is enabled once a role maps its required fields and every concept has a kind", () => {
    const done = { ...mapped, concepts: { Bonus: "bonus", Salary: "base" } } satisfies MappingDraft;
    expect(buttonTag(mapView(done, check()), "Next")).not.toContain('disabled=""');
    // Columns changed since the check: check again first.
    const stale = mapView(done, check({ fresh: false }));
    expect(buttonTag(stale, "Next")).toContain('disabled=""');
    expect(text(stale)).toContain("Check columns again");
    // A chosen role without its required fields.
    const half = {
      ...done,
      monthly: { ...done.monthly, fields: { person: "Employee" } },
    } satisfies MappingDraft;
    expect(draftToMapping(half)).toBeNull();
    expect(buttonTag(mapView(half, check()), "Next")).toContain('disabled=""');
  });

  it("the draft becomes the API mapping; nothing more than the manager chose", () => {
    const done = { ...mapped, concepts: { Bonus: "bonus", Salary: "base" } } satisfies MappingDraft;
    expect(draftToMapping(done)).toEqual({
      people: { sheet: "People", name: "Name", startDate: "Start", amount: "Salary" },
      monthly: {
        sheet: "Monthly",
        person: "Employee",
        period: "Month",
        concept: "Concept",
        amount: "Amount",
      },
      concepts: { Bonus: "bonus", Salary: "base" },
      decimalSeparator: ".",
      defaultCurrency: "USD",
    });
    expect(emptyDraft().decimalSeparator).toBe(".");
  });

  it("structural problems from the check are listed in words", () => {
    const html = mapView(mapped, check({ errors: [{ sheet: 2, row: null, code: "column_missing" }] }));
    expect(text(html)).toContain("Sheet 2: A chosen column isn't in that sheet.");
  });
});

describe("PreviewView", () => {
  const html = renderToStaticMarkup(
    <PreviewView
      result={result}
      applying={false}
      outcome={null}
      onConfirm={noop}
      onBack={noop}
      onRepreview={noop}
    />,
  );

  it("quotes the HR agent's explanation", () => {
    expect(html).toMatch(/<figcaption[^>]*>The HR agent says<\/figcaption>/);
    expect(text(html)).toContain(result.explanation);
  });

  it("lists the counts", () => {
    for (const line of ["New people 1", "Terms rows 1", "Past months 1", "Lines 2", "Skipped months 1"])
      expect(text(html)).toContain(line);
  });

  it("one table per past month, amounts through formatMinor", () => {
    const table = html.match(/<table[\s\S]*?<\/table>/)?.[0] ?? "";
    expect(text(table)).toContain("April 2019");
    expect(text(table)).toContain("Sample Person Base pay Salary 1,180.00 USD");
    expect(text(table)).toContain("Sample Person Bonus Bonus 50.00 USD");
    expect(text(table)).toContain("1,230.00 USD");
  });

  it("skipped months with their reason, row errors with sheet and row", () => {
    expect(text(html)).toContain("May 2019: already in HR, so it stays as it is.");
    expect(text(html)).toContain(
      "Sheet 2, row 14: The amount isn't a number with the chosen decimal separator.",
    );
    expect(rowErrorText({ sheet: null, row: null, code: "too_many_people" })).toBe(
      "The file has more than 500 people.",
    );
  });

  it("one primary Confirm button", () => {
    expect(buttonTag(html, "Confirm import")).not.toBe("");
  });
});
