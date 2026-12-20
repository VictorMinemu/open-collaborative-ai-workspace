import { inspectionExample, miniAppExamples, miniAppLimits } from "@ocw/contracts";
import { expect, it } from "vitest";
import { compileMiniApp } from "./compile";

it("compiles all sterile examples in a bounded parser and rechecks bindings", async () => {
  for (const { source, manifest } of miniAppExamples) {
    const result = await compileMiniApp(Buffer.from(source), manifest);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.view.length).toBeGreaterThan(2);
  }
});
it("rejects active, ambiguous, malformed, cross-boundary and over-budget content with fixed replies", async () => {
  const bad = [
    "<svg></svg>",
    "<script>test()</script>",
    '<span style="visibility:hidden">hello</span>',
    "<iframe></iframe>",
    '<span onclick="bad">label</span>',
    '<a href="/">Link</a>',
    '<span data-field="x" data-field="x"></span>',
    '<label>Info<input type="hidden"></label>',
    "<x-dynamic></x-dynamic>",
    "<strong>one</p>",
    "&lt;script&gt;",
    "&#x3c;iframe&gt;",
    "<p><p>bad</p></p>",
    "<!--bad-->",
    "https://outside.test",
    '<button data-op="create">send</button>',
    "<section>".repeat(miniAppLimits.depth) + "</section>".repeat(miniAppLimits.depth),
    "<p>entry</p>".repeat(600),
    "x".repeat(miniAppLimits.sourceBytes),
  ];
  for (const markup of bad) {
    const result = await compileMiniApp(
      Buffer.from("<section>" + markup + "</section>"),
      inspectionExample.manifest,
    );
    expect(result.ok, markup.slice(0, 30)).toBe(false);
    expect(Object.keys(result)).toEqual(["ok", "code"]);
  }
  expect((await compileMiniApp(Buffer.from([0xc1, 0x81]), inspectionExample.manifest)).ok).toBe(false);
  expect((await compileMiniApp(Buffer.from("sk-" + "x".repeat(32)), inspectionExample.manifest)).ok).toBe(
    false,
  );
});
