import { expect, it } from "vitest";
import { specialRoute } from "./special";

it("keeps only the stable repository, file or post reference for a public special route", () => {
  expect(specialRoute("https://www.github.com/org/pull-requests/pull/21?tab=files#discussion")).toEqual({
    kind: "issue",
    path: "/repos/org/pull-requests/issues/21",
  });
  expect(specialRoute("https://github.com/org/docs/blob/main/Intro%20Guide.md?plain=1")).toEqual({
    kind: "raw",
    path: "/org/docs/main/Intro%20Guide.md",
  });
  expect(specialRoute("https://github.com/org/docs/commits/")).toEqual({
    kind: "commits",
    path: "/repos/org/docs/commits?per_page=50",
  });
  expect(specialRoute("https://github.com/org/docs/commits/main?after=x")).toEqual({
    kind: "commits",
    path: "/repos/org/docs/commits?sha=main&per_page=50",
  });
  expect(specialRoute("https://twitter.com/public_user/status/3042?s=12")).toEqual({
    kind: "post",
    url: "https://x.com/public_user/status/3042",
  });
  expect(specialRoute("https://example.test/research.PDF?version=1")).toEqual({ kind: "pdf" });
});
it("does not misroute nonstandard ports or unrelated pages", () => {
  for (const raw of [
    "https://github.com:8443/org/repo",
    "https://example.test/file.pdf.html",
    "https://x.com/too_long_for_name/status/1",
    "https://github.com/org/repo/files",
    "https://github.com/org/repo/commits/main/src",
    "https://github.com/org/repo/commits/a%2fb",
    "https://x.com/user/status/22/photo/1",
  ])
    expect(specialRoute(raw)).toBeNull();
});
