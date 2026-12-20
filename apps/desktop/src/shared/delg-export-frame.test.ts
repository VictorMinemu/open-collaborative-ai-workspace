import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { isAllowedExportFrame, isAllowedNavigation } from "./urls";

it("permits only the configured API's exact export subframe from the signed-in Profile page", () => {
  const web = "https://workspace.example.net",
    api = "https://api.example.net",
    page = `${web}/settings/profile`;
  const url = `${api}/api/v1/me/exports/${randomUUID()}/download`;
  expect(isAllowedExportFrame(url, page, web, api)).toBe(true);
  expect(isAllowedNavigation(url, web)).toBe(false);
  for (const dest of [
    `${url}?`,
    `${url}#`,
    `${url}/more`,
    `${url}?receipt=no`,
    url.replace("https://", "https://viewer@"),
    url.replace("api.", "else."),
    url.replace("/download", "/receipt"),
    url.replace("/exports", "/other/../exports"),
  ]) {
    expect(isAllowedExportFrame(dest, page, web, api)).toBe(false);
  }
  for (const from of [web, "file:///workspace", `${page}/extra`, `${web}/chat`, `${api}/settings/profile`])
    expect(isAllowedExportFrame(url, from, web, api)).toBe(false);
  expect(isAllowedExportFrame(url, page, web, null)).toBe(false);
});
