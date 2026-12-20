import { randomUUID } from "node:crypto";
import type { MiniAppPublicLink, MiniAppPublicState } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PublicLinkList, revealDeadline, samePublicLink } from "./public-link-controls";

const expiresAt = "2026-12-20T00:00:00.000Z";
const link: MiniAppPublicLink = {
  id: randomUUID(),
  mode: "read",
  revision: 2,
  active: true,
  canRotate: false,
  expiresAt,
};
const state: MiniAppPublicState = { enabled: true, approved: [], collections: [], links: [link] };
const view = (current: MiniAppPublicState) =>
  renderToStaticMarkup(<PublicLinkList state={current} busy={false} select={() => {}} />);
it("offers redemption only for an approved request and rotation only for the original publisher", () => {
  expect(view(state)).toContain("Revoke link");
  expect(view(state)).not.toMatch(/Rotate link|Activate link|Copy link|https?:/);
  const issuer = {
    ...state,
    links: [{ ...link, canRotate: true }],
    approved: [
      { previewId: randomUUID(), mode: "submit" as const, expiresAt, destination: "Contact requests" },
    ],
  };
  for (const label of [
    "Rotate link",
    "Activate link",
    "Contact requests",
    "Read-only page",
    "Submit-only form",
  ]) {
    expect(view(issuer)).toContain(label);
  }
  expect(view({ ...issuer, enabled: false })).not.toMatch(/Activate link|Copy link|Rotate link|Revoke link/);
});
it("closes a reveal on a policy, actor, revision, grant or expiry change", () => {
  const mine = { ...link, canRotate: true };
  const current = { ...state, links: [mine] };
  const now = Date.parse(expiresAt) - 1;
  expect(samePublicLink(current, mine, now)).toBe(true);
  for (const other of [
    state,
    { ...current, enabled: false },
    { ...current, links: [] },
    { ...current, links: [{ ...mine, revision: 3 }] },
    { ...current, links: [{ ...mine, id: randomUUID() }] },
    { ...current, links: [{ ...mine, active: false }] },
  ]) {
    expect(samePublicLink(other, mine, now)).toBe(false);
  }
  expect(samePublicLink(current, mine, now + 2)).toBe(false);
});

it("never extends a disclosure when the active links list refreshes", () => {
  const issued = Date.parse(expiresAt) - 600_000;
  const expiration = revealDeadline(link, issued);
  expect(expiration).toBe(issued + 120_000);
  expect(revealDeadline(link, issued + 590_000)).toBe(Date.parse(expiresAt));
  const refreshedAt = issued + 120_001;
  expect(
    samePublicLink(
      { ...state, links: [{ ...link, canRotate: true }] },
      { ...link, canRotate: true },
      refreshedAt,
      expiration,
    ),
  ).toBe(false);
});
