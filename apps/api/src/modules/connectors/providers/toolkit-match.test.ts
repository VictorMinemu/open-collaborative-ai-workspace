import { expect, it } from "vitest";
import { matchToolkits, toolkitDisplayName } from "./toolkit-match";

const toolkits = [
  ["googleads", "Google Ads"],
  ["trello_mcp", "Trello MCP"],
  ["trello", "Trello"],
  ["fixture_mcp", "Fixture Notes MCP"],
  ["zoho_books", "Zoho Books"],
  ["zoho_mail", "Zoho Mail"],
  ["_1password", "1password"],
  ["capsule_crm", "Cápsule CRM"],
].map(([slug, name]) => ({ slug: slug as string, name: name as string }));
const exact = (said: string) => matchToolkits(toolkits, said).exact?.slug;

it("finds a service by its name however it is written", () => {
  for (const said of ["Google Ads", "google_ads", "GoogleAds", " google   ads "])
    expect(exact(said)).toBe("googleads");
  expect(exact("capsule crm")).toBe("capsule_crm");
  expect(exact("1Password")).toBe("_1password");
});

it("prefers the plain integration to the MCP one, which still answers to the short name", () => {
  expect(exact("Trello")).toBe("trello");
  expect(exact("Trello MCP")).toBe("trello_mcp");
  expect(exact("fixture notes")).toBe("fixture_mcp");
});

it("offers the ones that hold every word, never a guess", () => {
  expect(matchToolkits(toolkits, "zoho").close.map((t) => t.slug)).toEqual(["zoho_books", "zoho_mail"]);
  expect(matchToolkits(toolkits, "zoho mail").close).toEqual([]);
  for (const said of ["zoho payroll", "goog", "crm x", "a", "  ", "🙂"])
    expect(matchToolkits(toolkits, said)).toEqual({ exact: null, close: [] });
});

it("shows a provider's name on one clean line", () => {
  expect(toolkitDisplayName(" Zoho\u202e\u0000  Books\n")).toBe("Zoho Books");
  expect(toolkitDisplayName("x".repeat(200))).toHaveLength(72);
});
