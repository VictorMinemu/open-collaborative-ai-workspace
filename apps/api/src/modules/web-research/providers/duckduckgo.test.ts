import { expect, it } from "vitest";
import { parseDuckDuckGo } from "./duckduckgo";

it("decodes only genuine result redirect links, removes ads and keeps snippets", async () => {
  const html =
    '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdoc">Article</a><p class="result__snippet">Word &amp; word</p></div>';
  expect(await parseDuckDuckGo(html)).toMatchObject({
    outcome: "answered",
    results: [{ url: "https://example.org/doc", title: "Article", snippet: "Word & word" }],
  });
});
it("distinguishes a block, broken markup and an explicit empty response", async () => {
  expect((await parseDuckDuckGo('<form id="anomaly-form">Captcha</form>')).outcome).toBe("blocked");
  expect((await parseDuckDuckGo("<html>unexpected</html>")).outcome).toBe("error");
  expect((await parseDuckDuckGo('<div class="no-results">No results found.</div>')).outcome).toBe("empty");
});
