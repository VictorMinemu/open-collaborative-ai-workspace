import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ExportForm } from "./export-dialog";

function markup(
  destination: "download" | "saved",
  format: "markdown" | "pdf",
  status: "ready" | "preparing" | "secret" | "conflict" | "saved" = "ready",
) {
  return renderToStaticMarkup(
    <ExportForm
      format={format}
      destination={destination}
      name="Review"
      status={status}
      fileHref={status === "saved" ? "/agent/a/files/saved/b" : null}
      acknowledged={false}
      error={null}
      onDestination={vi.fn()}
      onFormat={vi.fn()}
      onName={vi.fn()}
      onAcknowledge={vi.fn()}
      submit={vi.fn()}
      cancel={vi.fn()}
    />,
  );
}
it("starts with an explicit choice, readable coverage and the exact action", () => {
  const html = markup("download", "markdown");
  for (const label of [
    "Includes current messages and readable thread replies.",
    "Markdown",
    "PDF",
    "Download Markdown",
    "Save to Files",
    "Cancel",
    "safe name",
  ])
    expect(html).toContain(label);
  expect(html).not.toContain("Open in Files");
  expect(markup("download", "pdf")).toContain("Download PDF");
});
it("explains independent retention and waits for a committed copy before linking", () => {
  const html = markup("saved", "pdf");
  expect(html).toContain(
    "This creates a private copy. It stays in Files if the conversation changes or disappears.",
  );
  expect(html).toContain("Save PDF to Files");
  expect(html).not.toContain("Open in Files");
  expect(markup("saved", "pdf", "preparing")).toContain("Preparing");
  expect(markup("saved", "pdf", "conflict")).toContain("different name");
  expect(markup("saved", "pdf", "secret")).toContain("Anyone who can open this file");
  expect(markup("saved", "pdf", "saved")).toContain("Open in Files");
});
