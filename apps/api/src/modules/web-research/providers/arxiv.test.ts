import { expect, it } from "vitest";
import { parseArxiv } from "./arxiv";
import { fixture } from "./fixtures";

it("reads arXiv's Atom titles and abstracts through the bounded parser", async () => {
  expect(await parseArxiv(fixture("arxiv", "search.xml"))).toMatchObject({
    outcome: "answered",
    results: [{ title: "Modelling participation in elections", publishedAt: "2024-05-06T12:00:00.000Z" }],
  });
  expect((await parseArxiv("<feed/>")).outcome).toBe("empty");
  expect((await parseArxiv("bad XML")).outcome).toBe("error");
});
