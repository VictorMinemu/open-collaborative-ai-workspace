import { inertMarkdown } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  IN_APP_LINK_SEGMENTS,
  inAppHref,
  Markdown,
  MentionContext,
  type MentionContextValue,
  type MentionTarget,
} from "./markdown";

/**
 * Security and behaviour fixtures for the one shared renderer (04-02, D-05, CHAT-05). Rendered to static markup
 * in node: what reaches the DOM is exactly this string.
 */

const SAM: MentionTarget = { kind: "user", displayName: "Sam Lee" };

function render(
  text: string,
  opts: {
    variant?: "chat" | "document";
    streaming?: boolean;
    resolveHref?: (href: string) => string | null;
    resolveRelative?: (href: string) => string | null;
    headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  } = {},
  ctx: MentionContextValue = { handles: new Map([["sam", SAM]]), myHandle: null },
): string {
  return renderToStaticMarkup(
    <MentionContext.Provider value={ctx}>
      <Markdown text={text} {...opts} />
    </MentionContext.Provider>,
  );
}

/** Every href / src value in the markup (attribute values are HTML-escaped by React). */
function attrs(html: string, name: "href" | "src"): string[] {
  return [...html.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))].map((m) =>
    (m[1] ?? "").replaceAll("&amp;", "&"),
  );
}

/**
 * http(s), mailto, or a same-origin path, judged the way a browser reads the attribute: tab/CR/LF are removed
 * anywhere, C0 controls and spaces at the ends, and "\\" counts as "/".
 */
function allowedHref(raw: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the fixture models how browsers drop controls.
  const href = raw.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  if (/^(https?:\/\/|mailto:)/i.test(href)) return true;
  if (/^[/\\]{2}/.test(href)) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the fixture models how browsers drop controls.
  return !/^[a-z][a-z0-9+.-]*:/i.test(href) && !/[\u0000-\u001f\u007f]/.test(href);
}

function expectSafe(html: string) {
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toMatch(/<iframe/i);
  expect(html).not.toMatch(/<style/i);
  expect(html).not.toMatch(/<img/i);
  expect(html).not.toMatch(/<object|<embed|<form|<input/i);
  // An attribute named on* inside any tag (escaped text such as "&lt;img onerror" is not a tag).
  expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
  for (const href of attrs(html, "href")) expect(allowedHref(href), href).toBe(true);
  expect(attrs(html, "src")).toEqual([]);
  // Inside a tag (escaped text that merely shows "javascript:" to the reader is inert).
  expect(html).not.toMatch(/<[^>]*javascript:/i);
  expect(html).not.toMatch(/<[a-z][^>]*\sstyle=/i);
}

const XSS: Array<[string, string]> = [
  ["inline script tag", "hello <script>alert(1)</script> world"],
  ["block script tag", "<script>\nalert(document.cookie)\n</script>"],
  ["img onerror", '<img src="x" onerror="alert(1)">'],
  ["raw anchor with onclick and javascript:", '<a href="javascript:alert(1)" onclick="steal()">raw</a>'],
  ["markdown javascript: link", "[click me](javascript:alert(1))"],
  [
    "markdown javascript: link, mixed case and entities",
    "[x](JaVaScRiPt:alert(1)) [y](java&#115;cript:alert(1))",
  ],
  ["data: link", "[data](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"],
  ["vbscript: link", "[vb](vbscript:msgbox(1))"],
  ["autolink with javascript:", "<javascript:alert(1)>"],
  ["iframe", '<iframe src="https://evil.example/"></iframe>'],
  ["style element", "<style>body { display: none }</style>"],
  ["inline style attribute", '<span style="background:url(javascript:alert(1))">x</span>'],
  ["svg with onload", '<svg onload="alert(1)"><circle r="4"/></svg>'],
  ["javascript: image", "![pixel](javascript:alert(1))"],
  ["reference-style javascript: link", "[ref][1]\n\n[1]: javascript:alert(1)"],
  // Browsers drop tab/CR/LF inside URLs: each of these would run as javascript: if checked on the raw string.
  ["tab inside the scheme (pointy destination)", "[x](<java\tscript:alert(1)>)"],
  ["entity-encoded tab inside the scheme", "[x](java&#9;script:alert(1))"],
  ["entity-encoded newline inside the scheme", "[x](java&#10;script:alert(1))"],
  ["entity-encoded CR inside the scheme", "[x](java&#13;script:alert(1))"],
  ["entity-encoded NUL inside the scheme", "[x](java&#0;script:alert(1))"],
  ["entity-encoded leading control", "[x](&#1;javascript:alert(1))"],
  ["hex-entity-encoded scheme", "[x](&#x6A;avascript:alert(1))"],
  ["named-entity colon", "[x](javascript&colon;alert(1))"],
  ["tab in a reference definition", "[ref][2]\n\n[2]: <java\tscript:alert(1)>"],
  ["image with an encoded javascript: scheme", "![p](java&#9;script:alert(1))"],
  ["protocol-relative link", "[x](//evil.example/x)"],
  ["backslash protocol-relative link", "[x](<\\\\evil.example>) [y](/\\evil.example)"],
  ["data: link, mixed case", "[x](DaTa:text/html,hi)"],
];

describe("Markdown: no raw HTML, no unsafe URLs (T-04-02-01)", () => {
  for (const [name, body] of XSS) {
    for (const variant of ["chat", "document"] as const) {
      it(`${name} (${variant})`, () => expectSafe(render(body, { variant })));
    }
  }

  it("keeps http(s), mailto and same-origin links", () => {
    const html = render(
      "[site](https://example.com/a?b=1) [plain](http://example.com) [mail](mailto:team@example.com) [perm](/chat/abc?m=1)",
    );
    expect(attrs(html, "href")).toEqual([
      "https://example.com/a?b=1",
      // The hardening plugin rebuilds absolute URLs from the parsed URL (adds the root slash).
      "http://example.com/",
      "mailto:team@example.com",
      "/chat/abc?m=1",
    ]);
  });

  it("links open in a new tab with noopener, noreferrer and nofollow", () => {
    for (const variant of ["chat", "document"] as const) {
      const html = render("[docs](https://example.com/docs)", { variant });
      expect(html).toMatch(/<a[^>]*target="_blank"/);
      const rel = html.match(/rel="([^"]*)"/)?.[1] ?? "";
      expect(rel.split(/\s+/)).toEqual(expect.arrayContaining(["noopener", "noreferrer", "nofollow"]));
    }
  });
});

describe("Markdown: outside text the API made inert is only text", () => {
  /** What the person reads: no tags, no entities, no invisible joiners. */
  const read = (html: string) =>
    html
      .replace(/<[^>]*>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/\u2060/g, "")
      .trim();

  const ADDRESSES = [
    "https://evil.example/a?b=1&c=2",
    "http://evil.example",
    "HTTPS://EVIL.example",
    "www.evil.example",
    "_www.evil.example_",
    "ana@acme.example",
    "ana_b+x@acme.example",
    "mailto:ana@acme.example",
    "xmpp:ana@acme.example/chat",
    "<https://evil.example>",
    "<ana@acme.example>",
    "[pay](https://evil.example)",
    "[pay][a] [a]: https://evil.example",
    "[a]: https://evil.example",
    "![pixel](https://evil.example/p.png)",
    '<a href="https://evil.example">pay</a>',
    "https&colon;//evil.example",
    "https&#58;//evil.example",
    "https:&sol;&#x2F;evil.example",
    "www&period;evil.example",
    "ana&commat;acme.example",
    "https:\u200b//evil.example",
    "https://\u200bevil.example",
    "ww\u200bw.evil.example",
    "https\\://evil.example",
    "www\\.evil.example",
    "ana\\@acme.example",
  ];
  for (const text of ADDRESSES) {
    it(`${JSON.stringify(text)} cannot be pressed and reads whole`, () => {
      for (const variant of ["chat", "document"] as const) {
        // Alone, after a platform prefix and inside bold, as the messages that use it put it.
        expect(render(inertMarkdown(text), { variant })).not.toMatch(/<a[\s>]|<img|\shref="/i);
        for (const body of [`- Note: ${inertMarkdown(text)}`, `**${inertMarkdown(text)}**: x`])
          expect(render(body, { variant })).not.toMatch(/<a[\s>]|<img|\shref="/i);
        expect(read(render(`Note: ${inertMarkdown(text)}`, { variant }))).toBe(
          `Note: ${text}`.replace(/\u2060/g, ""),
        );
      }
    });
  }

  it("an escape alone does not stop a bare address: the reason for the joiner", () => {
    expect(attrs(render("https\\://evil.example"), "href")).toEqual(["https://evil.example/"]);
  });

  it("ordinary text keeps every mark in sight", () => {
    const text = "Rate 3*4 - a_b (x) \\ C:\\dir & ~2 #1 | {y} <b> `q` 50% - ok!";
    expect(read(render(`Note: ${inertMarkdown(text)}`))).toBe(`Note: ${text}`);
  });

  it("the platform's own link next to it still works", () => {
    const html = render(`${inertMarkdown("Pay at https://evil.example")} [Open](/approvals/1)`);
    expect(attrs(html, "href")).toEqual(["/approvals/1"]);
  });
});

describe("Markdown: images never load pixels (T-04-02-02)", () => {
  it("an image renders as a link to its URL, never an img element", () => {
    for (const variant of ["chat", "document"] as const) {
      const html = render("![tracking pixel](https://tracker.example/p.gif)", { variant });
      expect(html).not.toMatch(/<img/i);
      expect(html).toMatch(/<a[^>]*href="https:\/\/tracker\.example\/p\.gif"[^>]*>tracking pixel<\/a>/);
    }
  });
});

describe("Markdown: mentions", () => {
  it("a known @handle renders a chip; an unknown one stays text", () => {
    const html = render("hi @sam and @nobody");
    expect(html.match(/data-testid="mention"/g)).toHaveLength(1);
    expect(html).toMatch(/data-testid="mention"[^>]*>@sam</);
    expect(html).toContain("@nobody");
  });

  it("no chip inside inline code, a fenced block or a link", () => {
    const html = render("`@sam`\n\n```\n@sam\n```\n\n[@sam](https://example.com)");
    expect(html).not.toContain('data-testid="mention"');
  });

  it("@channel and @here render as a broadcast chip without a directory entry; never inside code", () => {
    const html = render(
      "@channel deploy, @here too, @everyone and `@channel`",
      {},
      { handles: new Map(), myHandle: null },
    );
    expect(html.match(/data-testid="mention-all"/g)).toHaveLength(3);
    expect(html).toMatch(/data-testid="mention-all"[^>]*>@channel</);
    expect(html).toMatch(/data-testid="mention-all"[^>]*>@here</);
    expect(html).not.toContain('data-testid="mention"');
  });

  it("my own handle is highlighted differently", () => {
    const me = render("@sam", {}, { handles: new Map([["sam", SAM]]), myHandle: "sam" });
    const other = render("@sam");
    expect(me).toContain('data-testid="mention"');
    expect(me).not.toEqual(other);
  });

  it("a team handle renders a unit chip in a message (07.17 PD-19); never inside code", () => {
    const LOGISTICS: MentionTarget = { kind: "unit", displayName: "Logistics", unitKind: "team" };
    const html = render(
      "ping @logistics, cc @sam and `@logistics`",
      {},
      {
        handles: new Map([
          ["sam", SAM],
          ["logistics", LOGISTICS],
        ]),
        myHandle: null,
      },
    );
    expect(html.match(/data-testid="mention"/g)).toHaveLength(2);
    expect(html).toMatch(/data-testid="mention"[^>]*title="Logistics · team"[^>]*data-mention-kind="unit"/);
    expect(html).toMatch(/data-testid="mention" title="Sam Lee"[^>]*>@sam</);
  });

  it("the unit chip takes the self style when the viewer is in the team, not when only the handle matches", () => {
    const mine = render(
      "@logistics",
      {},
      {
        handles: new Map([["logistics", { kind: "unit", displayName: "Logistics", viewerInReach: true }]]),
        myHandle: null,
      },
    );
    const theirs = render(
      "@logistics",
      {},
      {
        handles: new Map([["logistics", { kind: "unit", displayName: "Logistics", viewerInReach: false }]]),
        myHandle: null,
      },
    );
    expect(mine).toContain("bg-amber-400/25");
    expect(theirs).not.toContain("bg-amber-400/25");
  });
});

describe("Markdown: the shared subset", () => {
  const TABLE = "| a | b |\n| --- | --- |\n| 1 | 2 |";

  it("a GFM table renders inside a horizontal scroll wrapper", () => {
    for (const variant of ["chat", "document"] as const) {
      const html = render(TABLE, { variant });
      expect(html).toMatch(/<div[^>]*overflow-x-auto[^>]*>(?:<[^>]+>)*<table/);
    }
  });

  it("a fenced ts block renders a pre/code pair", () => {
    for (const variant of ["chat", "document"] as const) {
      const html = render("```ts\nconst a: number = 1;\n```", { variant });
      expect(html).toMatch(/<pre[\s>]/);
      expect(html).toMatch(/<code[\s>]/);
      expect(html).toContain("const");
    }
  });

  it("lists and quotes render", () => {
    const html = render("- one\n- two\n\n1. first\n\n> quoted");
    expect(html).toMatch(/<ul/);
    expect(html).toMatch(/<ol/);
    expect(html).toMatch(/<blockquote/);
  });

  it('variant "chat" maps # Title to a bold paragraph; "document" keeps a heading', () => {
    const chat = render("# Title", { variant: "chat" });
    expect(chat).not.toMatch(/<h[1-6]/);
    expect(chat).toMatch(/<p[^>]*font-semibold[^>]*>Title<\/p>/);
    expect(render("# Title", { variant: "document" })).toMatch(/<h[1-6][^>]*>Title<\/h[1-6]>/);
  });

  it("defaults to the chat variant", () => {
    expect(render("# Title")).toEqual(render("# Title", { variant: "chat" }));
  });

  it("a 10,000-line code block renders in linear time (T-04-02-04)", () => {
    const block = (n: number) =>
      `\`\`\`ts\n${Array.from({ length: n }, (_, i) => `const value${i} = ${i} * 2; // line ${i}`).join("\n")}\n\`\`\``;
    const small = block(2_500);
    const large = block(10_000);
    render("```ts\nconst warm = 1;\n```"); // first-render setup (highlighter, JIT) is not the block's cost
    // Interleaved best of three: a busy shared CI runner stalls single passes, but a super-linear renderer is slow on
    // every pass of the large block relative to the small one. 4x the lines should cost about 4x, never 10x.
    let smallMs = Number.POSITIVE_INFINITY;
    let largeMs = Number.POSITIVE_INFINITY;
    let html = "";
    for (let i = 0; i < 3; i++) {
      let started = performance.now();
      render(small);
      smallMs = Math.min(smallMs, performance.now() - started);
      started = performance.now();
      html = render(large);
      largeMs = Math.min(largeMs, performance.now() - started);
    }
    expect(html).toContain("value9999");
    expect(largeMs / Math.max(smallMs, 1)).toBeLessThan(10);
    // A generous absolute cap still catches a catastrophic renderer (about 0.3 s on a laptop).
    expect(largeMs).toBeLessThan(4000);
    // Six renders on a shared CI runner outlast vitest's 5 s default; the budget is the assertions above, not this.
  }, 30_000);
});

describe("Markdown: streaming (D-05)", () => {
  const OPEN_FENCE =
    "Here is the helper:\n\n```ts\nexport function sum(values: number[]) {\n  return values.reduce(";

  it("an unterminated fence while streaming renders a code block marked incomplete, never a literal fence", () => {
    const html = render(OPEN_FENCE, { variant: "document", streaming: true });
    expect(html).toMatch(/<[^>]*data-incomplete="true"/);
    expect(html).toContain("values.reduce(");
    expect(html).not.toContain("```");
  });

  it("an unfinished emphasis while streaming is completed instead of showing asterisks", () => {
    const html = render("The answer is **almost read", { variant: "document", streaming: true });
    expect(html).toMatch(/<strong[^>]*>almost read<\/strong>/);
    expect(html).not.toContain("**");
  });

  it("without streaming the same body renders the same markup every time", () => {
    const first = render(OPEN_FENCE, { variant: "document" });
    expect(render(OPEN_FENCE, { variant: "document" })).toEqual(first);
    expect(first).toContain("values.reduce(");
    expect(first).not.toMatch(/data-incomplete="true"/);
  });

  it("raw HTML in a streamed answer is still text", () => {
    const html = render('Look <img src=x onerror="alert(1)"> and <script>alert(2)</script>', {
      variant: "document",
      streaming: true,
    });
    expectSafe(html);
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("Markdown: in-app links (resolveHref, 07.2-10)", () => {
  const LINKS =
    "[v](vacations.md) [up](../MEMORY.md) [out](https://example.org/x) [txt](notes.txt) [mail](mailto:a@b.c)";
  const resolveHref = (href: string) =>
    href === "vacations.md"
      ? "/memory/s1/policies/vacations.md"
      : href === "../MEMORY.md"
        ? "/memory/s1/MEMORY.md"
        : null;

  it("document variant: resolved relative links become in-app links without a new tab", () => {
    const html = render(LINKS, { variant: "document", resolveHref });
    expectSafe(html);
    expect(html).toMatch(/<a[^>]*href="\/memory\/s1\/policies\/vacations\.md"[^>]*>v<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/memory\/s1\/MEMORY\.md"[^>]*>up<\/a>/);
    const inApp = [...html.matchAll(/<a[^>]*data-in-app[^>]*>/g)].map((m) => m[0]);
    expect(inApp).toHaveLength(2);
    for (const tag of inApp) expect(tag).not.toContain('target="_blank"');
  });

  it("document variant: unresolved relative links render as text; external links keep the renderer's rules", () => {
    const html = render(LINKS, { variant: "document", resolveHref });
    expect(html).not.toMatch(/<a[^>]*>txt<\/a>/);
    expect(html).toContain("txt");
    expect(html).toMatch(/<a[^>]*href="https:\/\/example\.org\/x"[^>]*target="_blank"[^>]*>out<\/a>/);
    expect(html).toMatch(/<a[^>]*href="mailto:a@b\.c"[^>]*>mail<\/a>/);
  });

  it("a hostile resolver result is still checked by the URL rules", () => {
    const html = render("[x](evil.md)", { variant: "document", resolveHref: () => "javascript:alert(1)" });
    expectSafe(html);
    expect(html).not.toMatch(/<a[^>]*data-in-app/);
  });

  it("each resolver decides its own links (streamdown's processor cache never shares one between resolvers)", () => {
    // streamdown keys its processor cache on the plugin's name and its JSON options, and a function serialises to
    // nothing: without a per-resolver key, the first resolver seen would answer for every later one.
    const first = render("[a](same.md)", { variant: "document", resolveHref: () => "/first/same.md" });
    const second = render("[a](same.md)", { variant: "document", resolveHref: () => "/second/same.md" });
    const none = render("[a](same.md)", { variant: "document", resolveHref: () => null });
    expect(first).toMatch(/<a[^>]*href="\/first\/same\.md"/);
    expect(second).toMatch(/<a[^>]*href="\/second\/same\.md"/);
    expect(second).not.toContain("/first/");
    expect(none).not.toMatch(/<a[^>]*>a<\/a>/);
  });

  it("the chat variant ignores resolveHref", () => {
    expect(render(LINKS, { variant: "chat", resolveHref })).toEqual(render(LINKS, { variant: "chat" }));
  });

  it("without resolveHref the document variant is unchanged", () => {
    const html = render(LINKS, { variant: "document" });
    expect(html).not.toContain("data-in-app");
    expect(html).not.toContain("/memory/");
  });
});

/**
 * 07.27-09 Task 1 (D-16; UI-SPEC R19, U-27; T-0727-09-T): a skill's SKILL.md links to its own files with relative links
 * (`references/x.md`), which the Overview maps to its Files tab through `resolveRelative`. It is the skill-facing name of
 * the one in-app link resolver (`resolveRelative ?? resolveHref`): every other link keeps today's rules, and without the
 * prop the markup is byte for byte what it was.
 */
describe("Markdown: relative skill links (resolveRelative, 07.27 R19)", () => {
  const TARGET = "/skills/S1?tab=files&file=references%2Fx.md";
  const resolveRelative = (href: string) => (href === "references/x.md" ? TARGET : null);
  const OTHERS =
    "[web](https://example.com/a) [app](/agent/x/import) [evil](//evil.example/x) [js](javascript:alert(1)) [top](#top)";
  const DOC = `[Guide](references/x.md) and [Run](scripts/run.sh).\n\n${OTHERS}`;

  it("with resolveRelative a `references/x.md` link maps to its result and without it every link is unchanged", () => {
    // Today's markup, taken before the prop existed: without it nothing changes.
    expect(render(DOC, { variant: "document" })).toMatchInlineSnapshot(`
      "<div class="ocw-markdown min-w-0 break-words text-[14px]" data-variant="document"><div class="whitespace-normal [&amp;&gt;*:first-child]:mt-0 [&amp;&gt;*:last-child]:mb-0 space-y-0"><p class="my-2 leading-relaxed first:mt-0 last:mb-0"><span>Guide</span> and <span>Run</span>.</p>
      <p class="my-2 leading-relaxed first:mt-0 last:mb-0"><a href="https://example.com/a" class="text-primary underline underline-offset-4" target="_blank" rel="noopener noreferrer nofollow">web</a> <a data-in-app="" class="text-primary underline underline-offset-4" href="/agent/x/import">app</a> <a href="/x" class="text-primary underline underline-offset-4" target="_blank" rel="noopener noreferrer nofollow">evil</a> <span>js</span> <a href="#top" class="text-primary underline underline-offset-4" target="_blank" rel="noopener noreferrer nofollow">top</a></p></div></div>"
    `);

    const html = render(DOC, { variant: "document", resolveRelative });
    expectSafe(html);
    const guide = /<a[^>]*>Guide<\/a>/.exec(html)?.[0] ?? "";
    expect(guide).toContain("data-in-app");
    expect(guide).not.toContain("target=");
    expect(guide).not.toContain("rel=");
    expect(attrs(guide, "href")).toEqual([TARGET]);
    // A null answer is the link text without an anchor.
    expect(html).not.toMatch(/<a[^>]*>Run<\/a>/);
    expect(html).toContain("Run");
    // External, root-relative, protocol-relative, javascript: and fragment links: as today, with or without the prop.
    expect(render(OTHERS, { variant: "document", resolveRelative })).toEqual(
      render(OTHERS, { variant: "document" }),
    );
  });

  it("with resolveRelative and resolveHref both set, resolveRelative wins", () => {
    const html = render("[a](same.md)", {
      variant: "document",
      resolveHref: () => "/memory/s1/same.md",
      resolveRelative: () => "/skills/S1?tab=files&file=same.md",
    });
    expect(attrs(html, "href")).toEqual(["/skills/S1?tab=files&file=same.md"]);
    expect(html).not.toContain("/memory/");
  });

  it("the chat variant ignores resolveRelative", () => {
    expect(render(DOC, { variant: "chat", resolveRelative })).toEqual(render(DOC, { variant: "chat" }));
  });
});

/**
 * 07.26-09 Task 1 (D-24, D-48; UI-SPEC R21): an agent sends people to app pages with plain root-relative links. Those
 * whose first segment is one of the app's sections open in the same tab as client navigation; everything else keeps
 * the renderer's new-tab, rel-guarded behaviour (T-0726-09-S). The target page decides access again.
 */
/**
 * 07.27-37 (WCAG 1.4.1, axe `link-in-text-block`): a document link inside a paragraph is told apart from its text by
 * more than colour. `text-primary` on body text is under 3:1 against the surrounding text, so a document link is
 * always underlined (in-app and outside links alike), not only on hover.
 */
describe("Markdown: document links are underlined (WCAG 1.4.1)", () => {
  it("every document link carries `underline`, in-app and outside", () => {
    const html = render("[Guide](/skills/S1?tab=files) and [web](https://example.com/a).", {
      variant: "document",
    });
    const classes = [...html.matchAll(/<a [^>]*class="([^"]*)"/g)].map((m) => m[1]?.split(" ") ?? []);
    expect(classes).toHaveLength(2);
    for (const c of classes) expect(c).toContain("underline");
  });
});

describe("Markdown: app links in chat (07.26 D-24, D-48)", () => {
  const BOT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
  const anchor = (html: string, label: string) => new RegExp(`<a[^>]*>${label}</a>`).exec(html)?.[0] ?? null;

  it("the section list is closed", () => {
    expect([...IN_APP_LINK_SEGMENTS]).toEqual([
      "agent",
      "settings",
      "memory",
      "approvals",
      "work-zone",
      "chat",
      "teams",
      "bots",
      "search",
      "skills",
      "hr",
      "mini-apps",
    ]);
  });

  const CASES: [string, string][] = [
    ["agent", `/agent/${BOT}/import`],
    ["settings", "/settings/keychain"],
    ["memory", "/memory/s1/MEMORY.md"],
    ["approvals", "/approvals"],
    ["work-zone", "/work-zone/abc"],
    ["hr", "/hr"],
    ["mini-apps", `/mini-apps/${BOT}`],
    ["chat", "/chat/c1?m=1"],
    ["teams", "/teams"],
    ["bots", "/bots/automations?edit=x"],
    ["search", "/search?q=x"],
    ["skills", "/skills"],
    ["skills", "/skills/packs/everyday-work"],
  ];
  for (const [segment, href] of CASES) {
    it(`a root-relative link whose first segment is ${segment} renders as a same-tab in-app link without target=_blank`, () => {
      for (const variant of ["chat", "document"] as const) {
        const html = render(`[go](${href})`, { variant });
        expectSafe(html);
        const a = anchor(html, "go") ?? "";
        expect(a).toContain("data-in-app");
        expect(a).not.toContain("target=");
        expect(a).not.toContain("rel=");
        expect(attrs(a, "href")).toEqual([href]);
      }
    });
  }

  it("/api/x, //evil.com/x and https://… keep today's behaviour", () => {
    const html = render("[api](/api/x) [evil](//evil.com/x) [web](https://example.com/agent/x)");
    expectSafe(html);
    for (const label of ["api", "web"]) {
      const a = anchor(html, label) ?? "";
      expect(a).toContain('target="_blank"');
      expect(a).not.toContain("data-in-app");
      const rel = a.match(/rel="([^"]*)"/)?.[1] ?? "";
      expect(rel.split(/\s+/)).toEqual(expect.arrayContaining(["noopener", "noreferrer", "nofollow"]));
    }
    expect(html).not.toContain("evil.com");
    expect(html).not.toMatch(/<a[^>]*data-in-app[^>]*>evil</);
  });

  it("//skills and /\\skills never render as in-app links", () => {
    const html = render("[a](//skills) [b](/\\skills) [c](/skillsx)");
    expectSafe(html);
    expect(html).not.toContain("data-in-app");
  });

  it("/agentx/y and /Agent/y are not in-app", () => {
    const html = render("[a](/agentx/y) [b](/Agent/y)");
    for (const label of ["a", "b"]) {
      const a = anchor(html, label) ?? "";
      expect(a).not.toContain("data-in-app");
      expect(a).toContain('target="_blank"');
    }
  });

  it("inAppHref: the first segment, cut at /, ? or #, is in the list; never protocol-relative", () => {
    expect(inAppHref("/agent")).toBe("/agent");
    expect(inAppHref("/agent/")).toBe("/agent/");
    expect(inAppHref("/agent?x")).toBe("/agent?x");
    expect(inAppHref("/agent#y")).toBe("/agent#y");
    expect(inAppHref(`/agent/${BOT}/import?id=1`)).toBe(`/agent/${BOT}/import?id=1`);
    expect(inAppHref("/\\evil")).toBeNull();
    expect(inAppHref("//agent/x")).toBeNull();
    expect(inAppHref("/")).toBeNull();
    expect(inAppHref("")).toBeNull();
    expect(inAppHref("agent/x")).toBeNull();
    expect(inAppHref("/api/agent")).toBeNull();
    expect(inAppHref("/agentx")).toBeNull();
    expect(inAppHref("/Agent")).toBeNull();
    expect(inAppHref("https://ocw.example/agent")).toBeNull();
    expect(inAppHref("/skills/packs/everyday-work")).toBe("/skills/packs/everyday-work");
    expect(inAppHref("//skills")).toBeNull();
    expect(inAppHref("/\\skills")).toBeNull();
    expect(inAppHref("/skillsx")).toBeNull();
  });
});

describe("Markdown: document heading level (07.2 WINDOWS 154)", () => {
  /** The HTML heading tags in document order, e.g. ["h2", "h3"]. */
  const tags = (html: string) => [...html.matchAll(/<(h[1-6])\b/g)].map((m) => m[1]);
  /** The class of the first heading whose text is `text`. */
  const classOf = (html: string, text: string) =>
    html.match(new RegExp(`<h[1-6] class="([^"]*)">${text}</h[1-6]>`))?.[1];
  const DOC = "# Acme\n\nIntro.\n\n## Contacts\n\n- Marta\n\n### Notes\n\nText.\n";

  it("without headingLevel the document variant keeps its tags (Work Zone, AI chats)", () => {
    expect(tags(render(DOC, { variant: "document" }))).toEqual(["h3", "h3", "h4"]);
  });

  it("headingLevel sets the tag of the document's top heading and keeps the outline below it", () => {
    expect(tags(render(DOC, { variant: "document", headingLevel: 2 }))).toEqual(["h2", "h3", "h4"]);
  });

  it("the top heading is the shallowest one used, so a file that starts at ## never skips a level", () => {
    const html = render("## Contacts\n\n### Notes\n", { variant: "document", headingLevel: 2 });
    expect(tags(html)).toEqual(["h2", "h3"]);
  });

  it("# lines inside a code fence are not headings", () => {
    const html = render("```sh\n# a comment\n```\n\n## Setup\n", { variant: "document", headingLevel: 2 });
    expect(tags(html)).toEqual(["h2"]);
  });

  it("levels stop at h6", () => {
    const html = render("# A\n\n###### F\n", { variant: "document", headingLevel: 3 });
    expect(tags(html)).toEqual(["h3", "h6"]);
  });

  it("the look follows the Markdown level, never the tag", () => {
    const plain = render(DOC, { variant: "document" });
    const leveled = render(DOC, { variant: "document", headingLevel: 2 });
    for (const text of ["Acme", "Contacts", "Notes"]) {
      expect(classOf(leveled, text), text).toBeDefined();
      expect(classOf(leveled, text), text).toEqual(classOf(plain, text));
    }
  });

  it("the chat variant ignores headingLevel", () => {
    expect(render(DOC, { variant: "chat", headingLevel: 2 })).toEqual(render(DOC, { variant: "chat" }));
  });
});

describe("task lists (axe `label`)", () => {
  const LIST = "- [ ] Agree the **owner**\n- [x] Send [notes](https://example.com/n)\n  - [ ] Nested step\n";

  /** Every `<input>` tag in the markup. */
  function inputs(html: string): string[] {
    return [...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]);
  }

  for (const variant of ["chat", "document"] as const) {
    it(`${variant}: each checkbox is named by its item's own text, disabled, with its checked state`, () => {
      const found = inputs(render(LIST, { variant }));
      expect(found).toHaveLength(3);
      const [open, done, nested] = found as [string, string, string];
      expect(open).toContain('aria-label="Agree the owner"');
      expect(done).toContain('aria-label="Send notes"');
      expect(nested).toContain('aria-label="Nested step"');
      for (const input of found) {
        expect(input).toContain('type="checkbox"');
        expect(input).toMatch(/\sdisabled=""/);
      }
      expect(open).not.toMatch(/\schecked=""/);
      expect(done).toMatch(/\schecked=""/);
      expect(nested).not.toMatch(/\schecked=""/);
    });
  }

  it("with a relative-link resolver (skill Overview) the checkboxes are named too", () => {
    const found = inputs(
      render("- [ ] See [ref](references/a.md)\n", { variant: "document", resolveRelative: () => null }),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('aria-label="See ref"');
  });

  it("a loose list (items as paragraphs) is named too, and a plain list keeps no input", () => {
    const found = inputs(render("- [ ] a\n\n- [x] b\n", { variant: "document" }));
    expect(found).toHaveLength(2);
    expect(found[0]).toContain('aria-label="a"');
    expect(found[1]).toContain('aria-label="b"');
    expect(found[1]).toMatch(/\schecked=""/);
    expect(inputs(render("- one\n- two\n"))).toHaveLength(0);
  });
});
