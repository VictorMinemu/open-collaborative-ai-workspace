import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PublicationReview } from "./publish-dialog";

it("renders the canonical body as text, the authorized audience and the independent-copy warning", () => {
  const id = "00000000-0000-4000-8000-000000000002";
  const ui = renderToStaticMarkup(
    <PublicationReview
      preview={{
        channel: { id, name: "Product" },
        audience: { people: 3, agents: 1, visibility: "private" },
        fields: ["summary"],
        body: "<b>Notes</b> @team",
        actionHash: "a".repeat(64),
        expiresAt: "2030-01-01T00:00:00Z",
      }}
      onConfirm={vi.fn()}
      onCancel={vi.fn()}
      busy={false}
    />,
  );
  expect(ui).toContain("&lt;b&gt;Notes&lt;/b&gt; @team");
  expect(ui).not.toContain("<b>Notes</b>");
  for (const text of ["Product", "3 people", "1 agent", "independent copy", "Publish to channel", "Cancel"])
    expect(ui).toContain(text);
  expect(ui).not.toContain("a".repeat(64));
});
