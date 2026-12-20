import { createHash } from "node:crypto";
import { MiniAppInit, miniAppExamples, miniAppSample } from "@ocw/contracts";
import { expect, it } from "vitest";
import { compileMiniApp } from "./compile";
import { viewerDocument } from "./viewer-assets";
import { validInitialization, viewerDestination } from "./viewer-runtime.mjs";

it("hashes exactly the two fixed assets and varies only the deployer's trusted parents", () => {
  const { body, policy } = viewerDocument("https://workspace.example", null);
  for (const tag of ["script", "style"]) {
    const matches = Array.from(body.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "g")));
    expect(matches).toHaveLength(1);
    expect(policy).toContain(
      tag +
        "-src 'sha256-" +
        createHash("sha256")
          .update(matches[0]?.[1] ?? "")
          .digest("base64") +
        "'",
    );
  }
  expect(body).not.toMatch(
    /innerHTML|outerHTML|insertAdjacentHTML|srcdoc|\bfetch\(|XMLHttpRequest|cookie|localStorage|sessionStorage|indexedDB|\beval\(|\bFunction\(|\bimport\s|postMessage\([^)]*["']\*["']/,
  );
  expect(body).not.toContain("West annex");
  expect(policy).toContain("frame-ancestors https://workspace.example");
  expect(viewerDocument("https://workspace.example", "https://forms.example").policy).toContain(
    "frame-ancestors https://workspace.example https://forms.example",
  );
  expect(() => viewerDocument("https://bad.example/path", null)).toThrow();
});
it("keeps the sample trees byte-compatible with the bounded compiler and validates the child envelope independently", async () => {
  for (const which of [0, 1] as const) {
    const example = miniAppExamples[which];
    if (!example) throw new Error("Missing example");
    const result = await compileMiniApp(Buffer.from(example.source), example.manifest);
    if (!result.ok) throw new Error(result.code);
    const snapshot = miniAppSample(which);
    expect(snapshot.view).toEqual(result.value.view);
    const message = MiniAppInit.parse({
      abi: 1,
      kind: "init",
      mode: "sample",
      theme: "dark",
      correlation: snapshot.scope.appId,
      snapshot,
    });
    expect(validInitialization(message, message.correlation, "member")).toBe(true);
    for (const extra of [
      { theme: "system" },
      { handle: "secret" },
      { mode: "copy" },
      { snapshot: { ...snapshot, view: [{ tag: "script", parent: null }] } },
      { snapshot: { ...snapshot, scope: { ...snapshot.scope, userId: message.correlation } } },
      { snapshot: { ...snapshot, pages: { secret: { kind: "page", rows: [] } } } },
    ]) {
      expect(validInitialization({ ...message, ...extra }, message.correlation, "member")).toBe(false);
    }
  }
});

const installed = "ocw-app://workspace";
const member = "https://workspace.example";
const forms = "https://forms.example";
const correlation = "ba696cdc-c742-43bf-abc9-1edc793f6671";

it("fixes a single installed parent independently of both configured HTTP parents", () => {
  const { body, policy } = viewerDocument(member, forms, installed);
  expect(body).toContain('data-desktop="ocw-app://workspace"');
  expect(policy.split("; ").filter((p) => p.startsWith("frame-ancestors "))).toEqual([
    `frame-ancestors ${member} ${forms} ${installed}`,
  ]);
  for (const parent of [
    "",
    "*",
    "null",
    "ocw-app://workspace.test",
    "ocw-app://workspace:443",
    "ocw-app://user@workspace",
    "ocw-app://workspace/",
    "ocw-app://workspace/login",
    "ocw-app://workspace?query",
    "https://workspace",
  ]) {
    expect(() => viewerDocument(member, forms, parent)).toThrow();
    expect(
      viewerDestination(`#desktop.${correlation}`, { member, public: forms, desktop: parent }),
    ).toBeNull();
  }
});

it("selects exactly one port recipient, retaining member scope for desktop and public isolation", () => {
  const data = { member, public: forms, desktop: installed };
  for (const [name, target, context] of [
    ["desktop", installed, "member"],
    ["member", member, "member"],
    ["public", forms, "public"],
  ] as const) {
    expect(viewerDestination(`#${name}.${correlation}`, data)).toEqual({ target, context, correlation });
    for (const bad of [undefined, "", "*", "null", "https://bad.test/path", "https://*.test"]) {
      expect(viewerDestination(`#${name}.${correlation}`, { ...data, [name]: bad })).toBeNull();
    }
  }
  for (const kind of ["public", "member"])
    expect(viewerDestination(`#${kind}.${correlation}`, { ...data, [kind]: installed })).toBeNull();
  for (const fragment of [
    "#desktop",
    `#Desktop.${correlation}`,
    `#desktop.${correlation}?public`,
    `#desktop.${correlation.replace("-43bf", "-13bf")}`,
    `#public.desktop.${correlation}`,
  ])
    expect(viewerDestination(fragment, data)).toBeNull();
  const greeting = MiniAppInit.parse({
    abi: 1,
    kind: "init",
    mode: "sample",
    theme: "light",
    correlation,
    snapshot: miniAppSample(0),
  });
  expect(validInitialization(greeting, correlation, "public")).toBe(false);
  expect(validInitialization(greeting, crypto.randomUUID(), "member")).toBe(false);
});
