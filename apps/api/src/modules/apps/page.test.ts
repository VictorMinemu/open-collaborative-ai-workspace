import { AppCollections, AppDraft } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { framePage, pageProblems, splitPage } from "./page";

const collections = AppCollections.parse([
  { key: "issues", label: "Issues", fields: [{ key: "title", label: "Title", type: "text" }] },
]);
const good = `<!doctype html>
<html><head><meta charset="utf-8"><title>Issues</title>
<style>h1 { color: var(--accent) }</style></head>
<body><h1>Issues</h1><ul id="list"></ul>
<script>
const rows = await ocw.db.list("issues");
document.querySelector("#list").textContent = rows.length;
</script></body></html>`;

describe("problems for the agent", () => {
  it("accepts an ordinary page", () => expect(pageProblems(good, collections)).toEqual([]));

  it("names the line of a syntax error in the source", () => {
    expect(pageProblems(good.replace("rows.length;", "rows.length);"), collections)).toEqual([
      expect.stringMatching(/^Line 7: Unexpected token '\)'/),
    ]);
  });

  it.each([
    ['<script src="https://cdn.example/x.js"></script>', "cannot load scripts"],
    ['<link rel="stylesheet" href="x.css">', "cannot load files"],
    ['<p>a</p>\n<button onclick="go()">Go</button>', "Line 2: handlers written in HTML"],
    ['<iframe src="x"></iframe>', "cannot embed"],
    ['<img src="https://example.com/a.png">', "cannot load pictures"],
    ["<style>@import 'x'</style><p>a</p>", "CSS loads something"],
    ["<script>fetch('/x')</script>", "no internet"],
    ["<script>localStorage.setItem('a', 1)</script>", "nothing is stored"],
    [
      "<script>\n\nocw.db.watch('tasks', {}, show)</script>",
      'Line 3: the collection "tasks" is not declared. Declared: issues',
    ],
    ['<script type="text/babel">x</script>', "only plain JavaScript"],
    ["<script>import x from 'y'</script>", "no imports"],
    ["<!-- nothing -->", "empty"],
  ])("explains %s", (html, message) => {
    expect(pageProblems(html, collections).join("\n")).toContain(message);
  });

  it("does not mistake text in the code for markup", () => {
    expect(
      pageProblems(
        "<p>a</p><script>const help = '<link> and onclick= are words'; use(help)</script>",
        collections,
      ),
    ).toEqual([]);
  });

  it("refuses a page that carries a key", () => {
    const key = `sk-${"ant-api03-"}${"a1B2".repeat(20)}`;
    expect(pageProblems(`<script>const k = "${key}"</script>`, collections)[0]).toContain(
      "password or a key",
    );
  });
});

describe("the frame document", () => {
  it("keeps the source's line numbers in the code", () => {
    const { code } = splitPage(good);
    expect(code.split("\n")[5]).toBe('const rows = await ocw.db.list("issues");');
  });

  it("runs the lock before anything of the author and allows only its own four scripts", () => {
    const { document, policy } = framePage({ html: good, name: "Issues </title><b>" }, [
      "https://app.example",
    ]);
    const scripts = [...document.matchAll(/<script>/g)].map((m) => m.index);
    expect(scripts).toHaveLength(4);
    expect(document.indexOf("RTCPeerConnection")).toBeLessThan(scripts[1]!);
    expect(document.slice(scripts[2])).toContain("\\u003ch1>Issues");
    expect(document).toContain("Issues &lt;/title&gt;&lt;b&gt;");
    expect(policy.match(/'sha256-/g)).toHaveLength(4);
    expect(policy).not.toMatch(/script-src[^;]*unsafe/);
    for (const rule of ["sandbox allow-scripts", "default-src 'none'", "connect-src 'none'"])
      expect(policy.split("; ")).toContain(rule);
  });

  it("counts the lines before the author's code", () => {
    const { document } = framePage({ html: good, name: "Issues" }, ["https://app.example"]);
    const skipped = Number(/data-line="(\d+)"/.exec(document)?.[1]);
    expect(document.split("\n")[skipped + 5]).toContain('ocw.db.list("issues")');
  });
});

describe("hostile sources", () => {
  // Each of these made a pattern start again from every tag, or counted lines once for every problem.
  it.each([
    ["unclosed doctypes", "<!doctype ".repeat(50_000)],
    ["unclosed scripts", "<script ".repeat(60_000)],
    ["unclosed styles inside text", "<style ".repeat(70_000)],
    ["unclosed page tags", "<body ".repeat(80_000)],
    ["thousands of outside scripts", "<script src=x></script>".repeat(22_000)],
    ["thousands of unknown collections", `<script>${'ocw.db.list("x");'.repeat(28_000)}</script>`],
    ["thousands of links", "<link>".repeat(80_000)],
  ])("are read in time that grows with their size: %s", (_name, html) => {
    const started = performance.now();
    pageProblems(html, []);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

it("accepts the example every agent learns from", async () => {
  const { readFileSync } = await import("node:fs");
  const file = (name: string) => readFileSync(new URL(`./guide/${name}`, import.meta.url), "utf8");
  const draft = AppDraft.parse({ ...JSON.parse(file("example.json")), html: file("example.html") });
  expect(pageProblems(draft.html, draft.collections)).toEqual([]);
});
