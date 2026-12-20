import { expect, it } from "vitest";
import { parseFeedXml } from "./xml";

it("reads an arXiv Atom entry with titles, alternate links and dates", async () => {
  const xml =
    '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><!-- ignored <entry/> --><entry><id>http://arxiv.org/abs/1</id><title> A &amp; B </title><summary>Summary</summary><published>2026-09-01T00:00:00Z</published><link rel="related" href="http://arxiv.org/pdf/1"/><link rel="alternate" href="https://arxiv.org/abs/1"/></entry></feed>';
  expect(await parseFeedXml(xml)).toEqual([
    {
      id: "http://arxiv.org/abs/1",
      title: "A & B",
      summary: "Summary",
      published: "2026-09-01T00:00:00Z",
      link: "https://arxiv.org/abs/1",
    },
  ]);
});
it("refuses malformed feeds, declarations, entities and excessive depth or bytes", async () => {
  for (const xml of [
    "<feed><entry></feed>",
    "<feed><!-- unfinished</feed>",
    '<!DOCTYPE feed [<!ENTITY x SYSTEM "https://example.org/">]><feed>&x;</feed>',
    "<feed>&foo;</feed>",
    "<x>".repeat(65) + "</x>".repeat(65),
    "é".repeat(530_000),
  ]) {
    expect(await parseFeedXml(xml)).toBeNull();
  }
});
