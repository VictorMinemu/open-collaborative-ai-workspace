import { readFileSync } from "node:fs";
import type { WebProviderId } from "@ocw/contracts";
export const fixture = (id: WebProviderId, file = "search.json") =>
  readFileSync(
    new URL(`../../../../../../infra/fake-model/fixtures/web/providers/${id}/${file}`, import.meta.url),
    "utf8",
  ).replaceAll("{{ORIGIN}}", "https://example.test");
export function fixtureJson(id: WebProviderId, file = "search.json"): unknown {
  return JSON.parse(fixture(id, file));
}
