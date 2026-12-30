import { expect, it } from "vitest";
import { extractMentionHandles } from "./chat";
import { inertMarkdown, unlinkAddresses } from "./inert-markdown";

/** What the web makes of this text is in `apps/web/components/markdown/markdown.test.tsx`, on the real renderer. */
const WJ = "\u2060";

it("breaks bare addresses, whatever their case, once", () => {
  expect(unlinkAddresses("see https://a.example, HTTP://b.example or WWW.c.example")).toBe(
    `see https:${WJ}//a.example, HTTP:${WJ}//b.example or WWW${WJ}.c.example`,
  );
  // GFM links `www.` after a `_` too, where a regular expression sees no word boundary.
  expect(unlinkAddresses("_www.a.example")).toBe(`_www${WJ}.a.example`);
  expect(unlinkAddresses("ana@acme.example")).toBe(`ana@${WJ}acme.example`);
  const once = inertMarkdown("ana@acme.example https://a.example");
  expect(unlinkAddresses(once)).toBe(once);
  // `defuseMentions` already put one here.
  expect(unlinkAddresses(`${WJ}@sam`)).toBe(`${WJ}@sam`);
});

it("escapes mark-up and entities, mentions nobody and leaves other text alone", () => {
  expect(inertMarkdown("[x](y) *b* _i_ `c` ~s~ <b> &colon; \\")).toBe(
    "\\[x\\]\\(y\\) \\*b\\* \\_i\\_ \\`c\\` \\~s\\~ \\<b\\> \\&colon; \\\\",
  );
  expect(extractMentionHandles(inertMarkdown("@channel and @sam"))).toEqual([]);
  expect(inertMarkdown("Order #12 - 3/4 done: ready!")).toBe("Order #12 - 3/4 done: ready!");
});
