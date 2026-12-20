import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { shikiLanguageFor } from "./code-view";
import { DocumentBody } from "./document-body";
import { JsonBody } from "./json-body";
import { AudioBody, VideoBody } from "./media-body";
import { DelimitedBody, TableBody } from "./table-body";

const sheet = {
  name: "Totals",
  rows: [
    ["Account", "Amount"],
    ["<script>alert(1)</script>", "127.50"],
  ],
  columns: 2,
  hidden: false,
  truncated: false,
};

describe("Files preview bodies", () => {
  it("offers sheet controls, safe text, headers, truncation and a pager; hides the hidden tab initially", () => {
    const html = render(
      <TableBody
        name="report.xlsm"
        source="book"
        document={{
          macro: true,
          bookTruncated: false,
          sheets: [
            { ...sheet, truncated: true },
            { ...sheet, hidden: true, name: "Hidden rates" },
          ],
        }}
      />,
    );
    for (const part of [
      "body",
      "sheets",
      "sheet",
      "show-hidden",
      "filter",
      "count",
      "header-switch",
      "copy-rows",
      "grid",
      "sort",
      "pager",
      "notes",
      "truncated",
    ])
      expect(html).toContain('data-testid="table-' + part + '"');
    expect(html).not.toContain("Hidden rates");
    expect(html).toContain("Macros never run");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });
  it("offers source recovery for malformed delimited text", () => {
    const html = render(
      <DelimitedBody name="sample.csv" text={'Name,Cost\nHat,20\n"Broken'} source={false} />,
    );
    expect(html).toContain("table-parse-error");
    expect(html).toContain("View table anyway");
  });
  it("keeps native controls without autoplay and names the video", () => {
    const media = { name: "Clip", url: "/clip", onDownload: () => {} };
    for (const node of [<VideoBody key="video" {...media} />, <AudioBody key="audio" {...media} />]) {
      const html = render(node);
      expect(html).toMatch(/<(audio|video).*controls=""/);
      expect(html).toContain('preload="metadata"');
      expect(html).not.toMatch(/autoplay/iu);
      expect(html).toContain('aria-label="Clip"');
    }
  });
  it("keeps a download on failed conversions and announces progress", () => {
    const props = { name: "notes.docx", onDownload: () => {} };
    expect(render(<DocumentBody {...props} status="converting" />)).toContain("document-converting");
    const html = render(<DocumentBody {...props} status="unavailable" />);
    expect(html).toContain("document-no-sandbox");
    expect(html).toContain("Download");
  });
  it("names raw JSON after the open file even when its contents cannot be parsed", () => {
    const html = render(<JsonBody name="Draft & notes.json" text='{"incomplete": }' />);
    expect(html).toContain('data-testid="json-raw"');
    expect(html).toContain('aria-label="Contents of Draft &amp; notes.json"');
  });
  it.each(["report.JSON", "Events.jsonl", "values.ndjson", "Map.geojson"])(
    "retains JSON highlighting for the real name %s",
    (name) => expect(shikiLanguageFor(name, "code")).toBe("json"),
  );
  it("renders text-only JSON, displays malformed documents as raw, and caps JSONL", () => {
    const html = render(
      <JsonBody name="sales.json" text={JSON.stringify({ items: ["<a>", "b".repeat(600)] })} />,
    );
    for (const key of ["tree", "node", "show-all", "mode-formatted", "mode-raw"])
      expect(html).toContain("json-" + key);
    expect(html).toContain('data-path="$.items[0]"');
    expect(html).not.toContain("<a>");
    expect(render(<JsonBody name="empty.json" text='{"foo": }' />)).toContain("json-invalid");
    expect(render(<JsonBody name="file.jsonl" text={"[]\n".repeat(1001)} />)).toContain("json-lines-capped");
  });
});
