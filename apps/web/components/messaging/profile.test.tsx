import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { account, first, profile, second } from "./fixtures";
import { botOptions, ProfileEntry, PublicSummary } from "./profile";

describe("a public purpose", () => {
  it("has one bot on a public account even if another eligible bot exists", () => {
    const data = {
      revision: 5,
      profiles: [profile],
      bots: [
        { id: first, name: "Other", personal: false },
        { id: second, name: "Owner", personal: true },
      ],
      models: [profile.scope.model],
    };
    expect(botOptions({ ...account, mode: "public" }, data)).toEqual([data.bots[1]]);
    expect(botOptions(account, data)).toEqual(data.bots);
    expect(botOptions({ ...account, mode: "public" }, { ...data, bots: [data.bots[0]!] })).toEqual([]);
  });
  it("shows exactly the proposed public revision, allowed topics and disclosure", () => {
    const p = { ...profile, private: "PRIVATE_CANARY" };
    const html = render(<PublicSummary profile={p} provider={account.provider} />);
    for (const field of [
      "Public support",
      "tickets",
      "Only discuss entry tickets",
      "Europe/Madrid",
      "Fixture disclosure.",
      "Revision 4",
    ])
      expect(html).toContain(field);
    expect(html).not.toMatch(/PRIVATE_CANARY|Approve public replies/);
  });
});

it("does not start a draft with the prior account revision after a connection change", () => {
  const entry = (revision: number) =>
    render(
      <ProfileEntry
        account={{ ...account, revision: 3 }}
        data={{
          revision,
          profiles: [],
          bots: [{ id: first, name: "Front desk", personal: false }],
          models: [],
        }}
        onEdit={() => {}}
      />,
    );
  expect(entry(2)).toContain("disabled");
  expect(entry(3)).not.toContain("disabled=");
});
