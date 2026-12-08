import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { fileToBase64, importErrorText } from "@/lib/hr-import-queries";
import { emptyDraft, type MappingDraft } from "./import-steps";
import { ImportFromExcelLinkView, isDmRefusal, previewBody, uploadRoute } from "./import-wizard";

/** 07.21-16 (D-25, D-42, PD-12, PD-14): the import wizard's decisions, without a browser. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const done: MappingDraft = {
  ...emptyDraft(),
  monthly: {
    sheet: "Monthly",
    fields: { person: "Employee", period: "Month", concept: "Concept", amount: "Amount" },
  },
  concepts: { Salary: "base" },
};

describe("the People page link", () => {
  it("managers see Import from Excel, pointing at the wizard", () => {
    const html = renderToStaticMarkup(
      <ImportFromExcelLinkView manager>Import from Excel</ImportFromExcelLinkView>,
    );
    expect(html).toContain('href="/hr/people/import"');
    expect(html).toContain("Import from Excel");
  });

  it("anyone else sees nothing", () => {
    expect(
      renderToStaticMarkup(
        <ImportFromExcelLinkView manager={false}>Import from Excel</ImportFromExcelLinkView>,
      ),
    ).toBe("");
  });
});

describe("where the file goes", () => {
  it("into the manager's DM with the HR agent when bots are on and HR has an agent", () => {
    expect(uploadRoute({ bots: "on", agentId: ID(9) })).toEqual({ kind: "dm", agentId: ID(9) });
  });

  it("directly when bots are off or there is no HR agent", () => {
    expect(uploadRoute({ bots: "off", agentId: ID(9) })).toEqual({ kind: "direct" });
    expect(uploadRoute({ bots: "on", agentId: null })).toEqual({ kind: "direct" });
  });

  it("a refused DM (403, module off) falls back to the direct path; other errors do not", () => {
    expect(isDmRefusal(new ApiRequestError(403, "module_off", "off"))).toBe(true);
    expect(isDmRefusal(new ApiRequestError(403, "forbidden", "no"))).toBe(true);
    expect(isDmRefusal(new ApiRequestError(0, "network_error", "down"))).toBe(false);
    expect(isDmRefusal(new ApiRequestError(500, "internal", "boom"))).toBe(false);
  });
});

describe("the preview request", () => {
  it("an attachment import sends the mapping and the choices only", () => {
    expect(previewBody(done, {}, null)).toEqual({
      mapping: {
        people: null,
        monthly: {
          sheet: "Monthly",
          person: "Employee",
          period: "Month",
          concept: "Concept",
          amount: "Amount",
        },
        concepts: { Salary: "base" },
        decimalSeparator: ".",
      },
      resolutions: {},
    });
  });

  it("a direct import re-sends the same file from memory", () => {
    const body = previewBody(done, { "sample person": { action: "create" } }, "UEsDBA==");
    expect(body?.fileBase64).toBe("UEsDBA==");
    expect(body?.resolutions).toEqual({ "sample person": { action: "create" } });
  });

  it("no request while the mapping is incomplete", () => {
    expect(previewBody(emptyDraft(), {}, null)).toBeNull();
  });
});

describe("files and errors in words", () => {
  it("base64 of the file's bytes, made in the browser", async () => {
    expect(await fileToBase64(new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])]))).toBe("UEsDBA==");
  });

  it("API codes become plain sentences", () => {
    expect(importErrorText(new ApiRequestError(413, "too_large", "x"))).toBe(
      "This file is larger than 5 MB.",
    );
    expect(importErrorText(new ApiRequestError(400, "not_xlsx", "x"))).toBe(
      "This isn't an Excel workbook. Save it as .xlsx and try again.",
    );
    expect(importErrorText(new ApiRequestError(429, "busy", "x"))).toBe(
      "The server is reading other files. Try again in a minute.",
    );
  });
});
