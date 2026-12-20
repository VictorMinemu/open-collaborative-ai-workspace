import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AudienceChip, AudiencePicker, audienceDraft, sameAudience } from "./audience-picker";

it("keeps the reviewed team ids independent of names and selection order", () => {
  const view = {
    kind: "units" as const,
    units: [
      { id: "a", name: "Sales" },
      { id: "b", name: "West" },
    ],
  };
  expect(audienceDraft(view)).toEqual({ kind: "units", unitIds: ["a", "b"] });
  expect(sameAudience({ kind: "units", unitIds: ["b", "a"] }, audienceDraft(view))).toBe(true);
  expect(sameAudience({ kind: "everyone" }, audienceDraft(view))).toBe(false);
  expect(renderToStaticMarkup(<AudienceChip audience={view} />)).toContain("2 teams");
  expect(renderToStaticMarkup(<AudienceChip audience={{ kind: "everyone" }} />)).toBe("");
});
it("only a proposal or an existing person restriction may select one person", () => {
  const page = (proposer?: { id: string; name: string }) =>
    renderToStaticMarkup(
      <AudiencePicker value={{ kind: "everyone" }} onChange={() => {}} proposer={proposer} name="Ledger" />,
    );
  expect(page()).not.toContain("Only Ana");
  expect(page({ id: "a", name: "Ana" })).toContain("Only Ana");
  expect(page()).toContain("Who can use it");
});
