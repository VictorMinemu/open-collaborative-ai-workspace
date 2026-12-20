import { expect, it } from "vitest";
import { parseSearxng } from "./searxng";

it("distinguishes empty, suspended engines, unknown translations and invalid JSON", () => {
  expect(parseSearxng({ results: [], unresponsive_engines: [] }).outcome).toBe("empty");
  expect(parseSearxng({ results: [], unresponsive_engines: [["bing", "Suspended: CAPTCHA"]] })).toMatchObject(
    { outcome: "blocked", engines: [{ engine: "bing", outcome: "blocked" }] },
  );
  expect(parseSearxng({ results: [], unresponsive_engines: [["bing", "motivo desconocido"]] }).outcome).toBe(
    "error",
  );
  expect(parseSearxng({}).outcome).toBe("error");
});
it("counts working and failed engines individually without duplicating a result", () => {
  const answer = parseSearxng({
    results: [
      { title: "News", url: "https://example.com/news", content: "Report", engines: ["bing", "yahoo"] },
    ],
    unresponsive_engines: [["ddg", "timeout"]],
  });
  expect(answer.outcome).toBe("answered");
  expect(answer.results).toHaveLength(1);
  expect(answer.engines).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ engine: "ddg", outcome: "timeout" }),
      expect.objectContaining({ engine: "bing", outcome: "answered" }),
    ]),
  );
});
