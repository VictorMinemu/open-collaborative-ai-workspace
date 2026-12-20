import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { delegationKey, delegationState } from "@/lib/delegation-queries";
import {
  DelegationRequestForm,
  delegationTargetLabel,
  delegationTargets,
  requestSelection,
} from "./delegation-settings";

const id = "00000000-0000-4000-8000-000000000101",
  user = "00000000-0000-4000-8000-000000000102";
it("starts with no operation or permission and requires a current explicit end date", () => {
  const markup = renderToStaticMarkup(
    <DelegationRequestForm agentId={id} units={[]} bots={[]} busy={false} onSubmit={() => {}} />,
  );
  for (const text of [
    "Each change still needs your approval.",
    "Create team bots",
    "Edit bot names and descriptions",
    "Request pairing",
    "End time",
  ])
    expect(markup).toContain(text);
  expect(markup).not.toContain("checked=");
  expect(markup).toContain("disabled");
  expect(requestSelection("create", "", [], [])).toBeNull();
  expect(requestSelection("create", "organization", [], [])).toEqual({ operation: "create", unitId: null });
  expect(requestSelection("configure", user, [], [])).toBeNull();
});
it("keeps the complete distinguishing label available outside the clipped native picker", () => {
  const name = "International community operations and outreach";
  const team = { id, name, kind: "team" as const, handle: "outreach" };
  const other = { ...team, id: user, handle: "international" };
  expect(delegationTargetLabel(team)).toBe(`${name} · team · @outreach`);
  expect(delegationTargetLabel(other)).toBe(`${name} · team · @international`);
  expect(delegationTargetLabel({ id, name, username: "outreach-bot", scope: "team", status: "ready" })).toBe(
    `${name} · @outreach-bot`,
  );
});

it("excludes unavailable and personal targets and separates identities and roles", () => {
  const ready = { id, name: "Cedar", status: "ready" as const, scope: "team" as const, username: "cedar" };
  expect(
    delegationTargets([
      ready,
      { ...ready, scope: "personal", id: user },
      { ...ready, status: "disabled", id: user },
    ]),
  ).toEqual([ready]);
  expect(delegationKey(id, user, false)).not.toEqual(delegationKey(user, id, false));
  expect(delegationKey(id, user, false)).not.toEqual(delegationKey(id, user, true));
  expect(delegationState({ status: "requested", permissionsReady: false })).toBe("Waiting for permissions");
  expect(delegationState({ status: "active", permissionsReady: true })).toBe("Active");
  expect(delegationState({ status: "revoked", permissionsReady: false })).toBe("Ended");
});
