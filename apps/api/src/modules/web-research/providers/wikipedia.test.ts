import { expect, it } from "vitest";
import { parseWikipedia } from "./wikipedia";

it.each(["es", "en"] as const)("uses the %s article, strips markup and refuses malformed answers", (lang) => {
  const a = parseWikipedia(
    {
      pages: [
        {
          title: "Clara Campoamor",
          key: "Clara_Campoamor",
          excerpt: '<span class="searchmatch">Clara</span> &amp; the law',
        },
      ],
    },
    lang,
  );
  expect(a).toMatchObject({
    outcome: "answered",
    results: [
      {
        title: "Clara Campoamor",
        url: `https://${lang}.wikipedia.org/wiki/Clara_Campoamor`,
        snippet: "Clara & the law",
      },
    ],
  });
  expect(parseWikipedia({ pages: [] }, lang).outcome).toBe("empty");
  expect(parseWikipedia({ pages: [{ key: "X" }] }, lang).outcome).toBe("error");
});
