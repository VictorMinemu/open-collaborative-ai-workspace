import { describe, expect, it } from "vitest";
import {
  CONNECTOR_ACCOUNT_AUDIENCE_REFUSAL_CODES,
  CONNECTOR_ACCOUNT_AUDIENCE_TARGETS_MAX,
  CONNECTOR_WHO_CAN_USE_MAX,
  ConnectorAccountAccessRevoke,
  ConnectorAccountAudience,
  ConnectorAccountAudienceChange,
  ConnectorAccountAudienceKind,
  ConnectorAccountAudienceView,
  ConnectorAccountCreated,
  ConnectorAccountCreateRequest,
  ConnectorAccountEntry,
  ConnectorWhoCanUse,
  FORMER_MEMBER_NAME,
  FORMER_TEAM_NAME,
} from "./connector-accounts";

/** 07.40-05 (D-01, D-06, R-03, R-04, R-07; CC-06): the typed account surface 07.41 imports. */

const ids = (n: number) =>
  Array.from({ length: n }, (_, i) => `0190d5e2-7c3a-7cc2-9d2e-${String(i).padStart(12, "0")}`);
const [u1, u2] = ids(2) as [string, string];

describe("ConnectorAccountAudience", () => {
  it("parses every audience kind and only those (D-01)", () => {
    expect(ConnectorAccountAudience.parse({ kind: "owner" })).toEqual({ kind: "owner" });
    expect(ConnectorAccountAudience.parse({ kind: "company" })).toEqual({ kind: "company" });
    expect(ConnectorAccountAudience.parse({ kind: "units", unitIds: [u1] })).toEqual({
      kind: "units",
      unitIds: [u1],
    });
    expect(ConnectorAccountAudience.parse({ kind: "people", userIds: [u1, u2] })).toEqual({
      kind: "people",
      userIds: [u1, u2],
    });
    expect(ConnectorAccountAudience.parse({ kind: "bot", agentId: u1 })).toEqual({
      kind: "bot",
      agentId: u1,
    });
    const kinds = ConnectorAccountAudience.options.map((o) => o.shape.kind.value).sort();
    expect(kinds).toEqual([...ConnectorAccountAudienceKind.options].sort());
    expect(ConnectorAccountAudience.safeParse({ kind: "everyone" }).success).toBe(false);
  });

  it("bounds targets to 1..50 distinct stable ids", () => {
    expect(CONNECTOR_ACCOUNT_AUDIENCE_TARGETS_MAX).toBe(50);
    expect(ConnectorAccountAudience.safeParse({ kind: "units", unitIds: ids(50) }).success).toBe(true);
    expect(ConnectorAccountAudience.safeParse({ kind: "units", unitIds: ids(51) }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "people", userIds: ids(51) }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "units", unitIds: [] }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "people", userIds: [] }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "units", unitIds: [u1, u1] }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "people", userIds: [u2, u2] }).success).toBe(false);
    // Names are never ids (principle 11).
    expect(ConnectorAccountAudience.safeParse({ kind: "units", unitIds: ["Soporte"] }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "bot", agentId: "scout" }).success).toBe(false);
  });

  it("strict objects refuse unknown keys", () => {
    expect(ConnectorAccountAudience.safeParse({ kind: "owner", userId: u1 }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "company", unitIds: [u1] }).success).toBe(false);
    expect(ConnectorAccountAudience.safeParse({ kind: "units", unitIds: [u1], userIds: [u2] }).success).toBe(
      false,
    );
    expect(ConnectorAccountAudience.safeParse({ kind: "bot", agentId: u1, extra: 1 }).success).toBe(false);
  });
});

describe("ConnectorAccountAudienceChange (R-03)", () => {
  it("re-targets only among company, units and people", () => {
    expect(ConnectorAccountAudienceChange.parse({ kind: "company" })).toEqual({ kind: "company" });
    expect(ConnectorAccountAudienceChange.parse({ kind: "units", unitIds: [u1] }).kind).toBe("units");
    expect(ConnectorAccountAudienceChange.parse({ kind: "people", userIds: [u1] }).kind).toBe("people");
    expect(ConnectorAccountAudienceChange.safeParse({ kind: "owner" }).success).toBe(false);
    expect(ConnectorAccountAudienceChange.safeParse({ kind: "bot", agentId: u1 }).success).toBe(false);
    expect(ConnectorAccountAudienceChange.safeParse({ kind: "units", unitIds: ids(51) }).success).toBe(false);
    expect(ConnectorAccountAudienceChange.safeParse({ kind: "company", x: 1 }).success).toBe(false);
  });

  it("revokes one unit or one person by stable id", () => {
    expect(ConnectorAccountAccessRevoke.parse({ kind: "unit", targetId: u1 })).toEqual({
      kind: "unit",
      targetId: u1,
    });
    expect(ConnectorAccountAccessRevoke.safeParse({ kind: "company", targetId: u1 }).success).toBe(false);
    expect(ConnectorAccountAccessRevoke.safeParse({ kind: "user", targetId: "eve" }).success).toBe(false);
  });
});

describe("ConnectorAccountCreateRequest (D-06)", () => {
  it("extends the named-account create with an optional audience and client credentials", () => {
    expect(ConnectorAccountCreateRequest.parse({ label: "Work" })).toEqual({ label: "Work" });
    expect(
      ConnectorAccountCreateRequest.parse({ label: "soporte@", audience: { kind: "units", unitIds: [u1] } }),
    ).toEqual({ label: "soporte@", audience: { kind: "units", unitIds: [u1] } });
    const cc = {
      label: "info@",
      audience: { kind: "company" },
      clientCredentials: {
        clientId: "cid",
        clientSecret: "s3cret",
        tokenEndpoint: "https://idp.example/token",
      },
    };
    expect(ConnectorAccountCreateRequest.parse(cc)).toEqual(cc);
  });

  it("refuses unknown keys, a bad audience, a secret together with client credentials, or no client secret", () => {
    expect(ConnectorAccountCreateRequest.safeParse({ label: "Work", scope: "org" }).success).toBe(false);
    expect(
      ConnectorAccountCreateRequest.safeParse({ label: "Work", audience: { kind: "units", unitIds: [] } })
        .success,
    ).toBe(false);
    expect(
      ConnectorAccountCreateRequest.safeParse({
        label: "Work",
        secret: "k",
        clientCredentials: { clientId: "cid", clientSecret: "s" },
      }).success,
    ).toBe(false);
    // A new account has no stored client secret to keep.
    expect(
      ConnectorAccountCreateRequest.safeParse({ label: "Work", clientCredentials: { clientId: "cid" } })
        .success,
    ).toBe(false);
    expect(ConnectorAccountCreateRequest.safeParse({ label: "default" }).success).toBe(false);
  });
});

describe("views and who can use X (D-06, R-04, R-07)", () => {
  const entry = {
    id: u1,
    label: "soporte@",
    audience: { kind: "units", units: [{ id: u2, name: FORMER_TEAM_NAME }] },
    status: "connected",
    own: false,
    canManage: true,
    people: 3,
  } as const;

  it("names targets per viewer, with fallbacks for removed teams and members", () => {
    expect(FORMER_TEAM_NAME).toBe("Former team");
    expect(FORMER_MEMBER_NAME).toBe("Former member");
    expect(ConnectorAccountAudienceView.parse({ kind: "company" })).toEqual({ kind: "company" });
    expect(ConnectorAccountAudienceView.parse({ kind: "owner" })).toEqual({ kind: "owner" });
    // A viewer who may not see the targets gets the kind alone.
    expect(ConnectorAccountAudienceView.parse({ kind: "units" })).toEqual({ kind: "units" });
    expect(
      ConnectorAccountAudienceView.parse({ kind: "people", people: [{ id: u1, name: FORMER_MEMBER_NAME }] }),
    ).toMatchObject({ kind: "people" });
    expect(ConnectorAccountAudienceView.parse({ kind: "bot", agentId: u1, name: "Scout" })).toMatchObject({
      kind: "bot",
    });
    expect(ConnectorAccountAudienceView.safeParse({ kind: "units", unitIds: [u1] }).success).toBe(false);
  });

  it("lists at most 200 accounts with own, canManage, people, personal counts and the cell-managed flag", () => {
    expect(CONNECTOR_WHO_CAN_USE_MAX).toBe(200);
    expect(ConnectorAccountEntry.parse(entry)).toEqual(entry);
    expect(ConnectorAccountEntry.parse({ ...entry, people: null }).people).toBeNull();
    expect(ConnectorAccountEntry.safeParse({ ...entry, secretId: u1 }).success).toBe(false);
    const who = { serverId: u2, accounts: [entry], personalAccounts: 4, cellManaged: false };
    expect(ConnectorWhoCanUse.parse(who)).toEqual(who);
    expect(
      ConnectorWhoCanUse.parse({ ...who, accounts: [], personalAccounts: null, cellManaged: true }),
    ).toEqual({
      serverId: u2,
      accounts: [],
      personalAccounts: null,
      cellManaged: true,
    });
    const many = Array.from({ length: 201 }, () => entry);
    expect(ConnectorWhoCanUse.safeParse({ ...who, accounts: many }).success).toBe(false);
    expect(ConnectorWhoCanUse.safeParse({ ...who, extra: true }).success).toBe(false);
  });

  it("answers a create with the account or the sign-in URL", () => {
    expect(ConnectorAccountCreated.parse({ account: entry })).toEqual({ account: entry });
    expect(ConnectorAccountCreated.parse({ authorizeUrl: "https://idp.example/authorize" })).toEqual({
      authorizeUrl: "https://idp.example/authorize",
    });
    expect(ConnectorAccountCreated.safeParse({}).success).toBe(false);
  });

  it("publishes the audience refusal codes", () => {
    expect(CONNECTOR_ACCOUNT_AUDIENCE_REFUSAL_CODES).toEqual([
      "audience_fixed",
      "audience_empty",
      "audience_not_allowed",
      "target_not_found",
    ]);
  });
});
