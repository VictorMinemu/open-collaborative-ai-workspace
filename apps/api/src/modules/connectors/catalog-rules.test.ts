import { CONNECTOR_PROXY_MODES, ConnectorAuthMode, normalizeConnectorUrl } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  addressFor,
  catalogUsable,
  isMemberInstall,
  isMemberPersonalInstall,
  nameRestricted,
  ruleRowsOf,
} from "./catalog-rules";

/**
 * 07.41-15 review (D, F, H): the catalog rules every connect path shares. A member's personal install restricts nobody
 * while it is theirs and on; an admin's server, a re-scoped install or a disabled one is an admin's decision.
 */

const URL_A = "https://a.example/mcp";
const KEY_A = normalizeConnectorUrl(URL_A) as string;

const row = (over: {
  name?: string;
  url?: string | null;
  orgEnabled?: boolean;
  authMode?: ConnectorAuthMode;
  usable?: boolean;
  memberInstalled?: boolean;
}) => ({
  server: {
    id: "srv",
    name: over.name ?? "Tasks",
    url: over.url === undefined ? URL_A : over.url,
    orgEnabled: over.orgEnabled ?? true,
    authMode: over.authMode ?? ("per_member_oauth" as ConnectorAuthMode),
  },
  usable: over.usable ?? true,
  memberInstalled: over.memberInstalled ?? false,
});

describe("isMemberPersonalInstall", () => {
  const ana = "00000000-0000-4000-8000-0000000000a1";
  const mine = { installOrigin: "member", createdBy: ana, orgEnabled: true };
  const only = [{ kind: "user", targetId: ana }];

  it("a member's install, still theirs alone and on, is personal", () => {
    expect(isMemberPersonalInstall(mine, only)).toBe(true);
  });

  it("an admin disabling it makes it an admin's decision", () => {
    expect(isMemberPersonalInstall({ ...mine, orgEnabled: false }, only)).toBe(false);
  });

  it("an admin's server, or a re-scoped install, is never personal", () => {
    expect(isMemberPersonalInstall({ ...mine, installOrigin: "admin" }, only)).toBe(false);
    expect(isMemberPersonalInstall(mine, [{ kind: "everyone", targetId: "" }])).toBe(false);
    expect(isMemberPersonalInstall(mine, [...only, { kind: "user", targetId: "someone-else" }])).toBe(false);
  });
});

describe("isMemberInstall (07.41 review HI-03): who decided, not who may use it now", () => {
  const ana = "00000000-0000-4000-8000-0000000000a1";
  const mine = { installOrigin: "member", createdBy: ana, orgEnabled: true };

  it("a member's install is a member's whatever its audience: a lead opening it to their team decides nothing for others", () => {
    expect(isMemberInstall(mine)).toBe(true);
  });

  it("an admin's server (an admin re-scoping a member's install records it as theirs) or a disabled one is an admin's", () => {
    expect(isMemberInstall({ ...mine, installOrigin: "admin" })).toBe(false);
    expect(isMemberInstall({ ...mine, orgEnabled: false })).toBe(false);
    expect(isMemberInstall({ ...mine, createdBy: null })).toBe(false);
  });
});

describe("catalogUsable: one effective usability for every connect path", () => {
  const cell = ConnectorAuthMode.options.find((m) => !CONNECTOR_PROXY_MODES.includes(m)) as ConnectorAuthMode;

  it("needs the audience, the organization's switch on the server and a proxied mode", () => {
    expect(catalogUsable(true, { orgEnabled: true, authMode: "per_member_oauth" })).toBe(true);
    expect(catalogUsable(false, { orgEnabled: true, authMode: "per_member_oauth" })).toBe(false);
    expect(catalogUsable(true, { orgEnabled: false, authMode: "per_member_oauth" })).toBe(false);
    expect(catalogUsable(true, { orgEnabled: true, authMode: cell })).toBe(false);
  });
});

describe("addressFor", () => {
  it("the asker's own usable server there is used as is", () => {
    expect(addressFor([row({})], KEY_A)).toMatchObject({ kind: "existing" });
  });

  it("a disabled server there, even one the asker's audience covers, holds the address", () => {
    expect(addressFor([row({ usable: false })], KEY_A)).toEqual({ kind: "held" });
  });

  it("another member's personal install there does not; nothing there is open", () => {
    expect(addressFor([row({ usable: false, memberInstalled: true })], KEY_A)).toEqual({ kind: "open" });
    expect(addressFor([row({ url: "https://b.example/mcp" })], KEY_A)).toEqual({ kind: "open" });
    expect(addressFor([row({ url: null })], KEY_A)).toEqual({ kind: "open" });
  });
});

describe("ruleRowsOf feeds nameRestricted the same usability", () => {
  it("a disabled admin server restricts its name; a member's personal install does not", () => {
    expect(nameRestricted(ruleRowsOf([row({ usable: false })]), ["tasks"])).toBe(true);
    expect(nameRestricted(ruleRowsOf([row({ usable: false, memberInstalled: true })]), ["tasks"])).toBe(
      false,
    );
    expect(nameRestricted(ruleRowsOf([row({})]), ["tasks"])).toBe(false);
  });
});
