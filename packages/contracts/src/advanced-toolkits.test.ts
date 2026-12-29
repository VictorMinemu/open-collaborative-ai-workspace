import { expect, it } from "vitest";
import { ADVANCED_TOOLKITS, composioToolkitFor, toolkitName } from "./advanced-toolkits";
import { accountMethodForMode } from "./connector-accounts";
import {
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
  rendersInCell,
  usesConnectorProxy,
} from "./connectors";

it("maps reviewed tools by a precise name, never by company alone", () => {
  for (const [id, word, slug] of [
    ["gmail-mcp", "Gmail", "gmail"],
    ["google-workspace-mcp", "Drive", "googledrive"],
    ["microsoft-365-mcp", "Outlook", "outlook"],
    ["microsoft-365-mcp", "Teams", "microsoft_teams"],
    ["microsoft-365-mcp", "OneDrive", "one_drive"],
    ["slack-mcp", "Slack", "slack"],
  ] as const)
    expect(composioToolkitFor(id, word)?.slug).toBe(slug);
  for (const word of ["microsoft", "office", "work iq", "outlook calendar"])
    expect(composioToolkitFor("microsoft-365-mcp", word)).toBeNull();
  expect(composioToolkitFor("unknown", "gmail")).toBeNull();
  // ADR-0167: the networks with an official way in, and none for the two without one.
  for (const [word, slug] of [
    ["Instagram", "instagram"],
    ["Facebook Page", "facebook"],
    ["LinkedIn", "linkedin"],
  ] as const) {
    expect(directoryByAlias(word)).toBeNull();
    expect(composioToolkitFor("", word)?.slug).toBe(slug);
  }
  for (const word of ["X", "Twitter", "TikTok"]) expect(composioToolkitFor("", word)).toBeNull();
  expect(new Set(ADVANCED_TOOLKITS.map((t) => t.slug)).size).toBe(ADVANCED_TOOLKITS.length);
  for (const { slug, name } of ADVANCED_TOOLKITS) {
    expect(slug).toMatch(/^[a-z0-9_]{1,64}$/);
    expect(toolkitName(slug)).toBe(name);
  }
  expect(toolkitName("missing")).toBeNull();
});
it("provider accounts only use the API proxy", () => {
  const mode = "provider_hosted";
  expect(accountMethodForMode(mode)).toBe("provider");
  expect(
    [isProviderHostedMode, usesConnectorProxy, isOrgCredentialMode, isPerMemberMode, rendersInCell].map(
      (fn) => fn(mode),
    ),
  ).toEqual([true, true, false, false, false]);
});

import { directoryByAlias } from "./connector-directory";

it("routes GitHub from its actual directory match", () => {
  expect(composioToolkitFor(directoryByAlias("GitHub")?.id ?? "", "GitHub")?.slug).toBe("github");
});
