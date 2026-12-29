import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Phase 33 D-01 (UI-SPEC § 2.3, § 2.4): the fog is cheap on phones. A pure, static proof over the marked block of
 * `globals.css` (between `ocw-fog:start` and `ocw-fog:end`): its keyframes animate only `transform` (the clouds) or
 * `opacity` (the box's fade in and out), every animation it names is one of them, no transition touches another
 * property, and no rule in it declares a filter, a blend mode or a backdrop-filter other than `none`. This is the
 * automated half of the transform-only rule; the Performance trace (plan 11) is the runtime half. A failure means the
 * CSS changes, never these rules.
 */

const css = readFileSync(join(__dirname, "../../../app/globals.css"), "utf8");

function fogBlock(): string {
  const start = css.indexOf("/* ocw-fog:start */");
  const end = css.indexOf("/* ocw-fog:end */");
  if (start < 0 || end < start) throw new Error("no ocw-fog:start / ocw-fog:end block in globals.css");
  return css.slice(start, end);
}

type Decl = { prop: string; value: string };
type CssNode =
  | { kind: "at"; prelude: string; children: CssNode[] }
  | { kind: "rule"; selector: string; decls: Decl[] };

/** Splits `text` on `sep` outside parentheses. */
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function declarations(body: string): Decl[] {
  return splitTop(body, ";").map((d) => {
    const colon = d.indexOf(":");
    if (colon < 0) throw new Error(`not a declaration: ${d}`);
    return { prop: d.slice(0, colon).trim().toLowerCase(), value: d.slice(colon + 1).trim() };
  });
}

/**
 * A small brace-matching scanner: at-rules (`@keyframes`, `@media`) hold child nodes, plain rules (and keyframe steps)
 * hold declarations. A nested rule inside a plain rule is refused, so nothing can hide from the checks below.
 */
function parse(source: string): CssNode[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const nodes: CssNode[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) {
      if (text.slice(i).trim()) throw new Error(`trailing CSS outside a rule: ${text.slice(i).trim()}`);
      break;
    }
    const prelude = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    for (; j < text.length && depth > 0; j++) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
    }
    if (depth !== 0) throw new Error(`unbalanced braces after ${prelude}`);
    const body = text.slice(open + 1, j - 1);
    if (prelude.startsWith("@")) nodes.push({ kind: "at", prelude, children: parse(body) });
    else if (body.includes("{")) throw new Error(`nested rule inside ${prelude}`);
    else nodes.push({ kind: "rule", selector: prelude, decls: declarations(body) });
    i = j;
  }
  return nodes;
}

function* walk(nodes: CssNode[]): Generator<CssNode> {
  for (const node of nodes) {
    yield node;
    if (node.kind === "at") yield* walk(node.children);
  }
}

const keyframeName = (node: CssNode) =>
  node.kind === "at" ? node.prelude.match(/^@keyframes\s+([\w-]+)$/)?.[1] : undefined;

/** The properties every keyframes rule animates, across all its steps. */
function keyframeProps(nodes: CssNode[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const node of walk(nodes)) {
    const name = keyframeName(node);
    if (!name || node.kind !== "at") continue;
    const props = new Set<string>();
    for (const step of node.children) {
      if (step.kind !== "rule") throw new Error(`@keyframes ${name} holds a non-step`);
      for (const d of step.decls) props.add(d.prop);
    }
    out.set(name, props);
  }
  return out;
}

/** The fog's cheap properties (UI-SPEC § 2.4). */
const ALLOWED = new Set(["transform", "opacity"]);
const CLOUD_KEYFRAMES = ["ocw-fog-a", "ocw-fog-b", "ocw-fog-c", "ocw-fog-d"];
const FADE_KEYFRAMES = ["ocw-fog-in", "ocw-fog-out"];
const FOG_KEYFRAMES = [...FADE_KEYFRAMES, ...CLOUD_KEYFRAMES];
const FORBIDDEN = [
  "filter",
  "-webkit-filter",
  "mix-blend-mode",
  "backdrop-filter",
  "-webkit-backdrop-filter",
];

const ANIMATION_KEYWORDS = new Set([
  "none",
  "infinite",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "forwards",
  "backwards",
  "both",
  "running",
  "paused",
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
]);

/** The keyframe names an `animation` / `animation-name` value refers to (times, counts and keywords dropped). */
function animationNames(decl: Decl): string[] {
  if (/var\(|cubic-bezier\(|steps\(/.test(decl.value)) return [`<unverifiable: ${decl.value}>`];
  return splitTop(decl.value, ",").flatMap((one) =>
    one.split(/\s+/).filter((t) => t && !ANIMATION_KEYWORDS.has(t) && !/^-?[\d.]+(m?s)?$/.test(t)),
  );
}

/** Every rule the fog motion contract forbids, as readable lines; empty when the CSS keeps it. */
function violations(source: string): string[] {
  const nodes = parse(source);
  const found: string[] = [];
  const frames = keyframeProps(nodes);
  for (const [name, props] of frames) {
    const allowed = CLOUD_KEYFRAMES.includes(name)
      ? ["transform"]
      : FADE_KEYFRAMES.includes(name)
        ? ["opacity"]
        : [...ALLOWED];
    for (const prop of props) {
      if (!allowed.includes(prop)) found.push(`@keyframes ${name} animates ${prop}`);
    }
  }
  for (const node of walk(nodes)) {
    if (node.kind !== "rule") continue;
    for (const d of node.decls) {
      if (d.prop === "animation" || d.prop === "animation-name") {
        for (const name of animationNames(d)) {
          if (!frames.has(name))
            found.push(`${node.selector} names animation ${name} not defined in the block`);
        }
      }
      if (d.prop === "transition" || d.prop === "transition-property") {
        for (const one of splitTop(d.value, ",")) {
          const prop = d.prop === "transition" ? (one.split(/\s+/)[0] ?? "") : one;
          if (!ALLOWED.has(prop)) found.push(`${node.selector} transitions ${prop}`);
        }
      }
      if (FORBIDDEN.includes(d.prop) && !(d.prop.endsWith("backdrop-filter") && d.value === "none")) {
        found.push(`${node.selector} declares ${d.prop}: ${d.value}`);
      }
    }
  }
  if (/blur\(/.test(source.replace(/\/\*[\s\S]*?\*\//g, ""))) found.push("blur( appears in the block");
  return found;
}

describe("the fog block's motion contract (UI-SPEC § 2.3, § 2.4)", () => {
  const block = fogBlock();
  const nodes = parse(block);

  it("defines exactly the six ocw-fog keyframes", () => {
    const names = [...walk(nodes)].map(keyframeName).filter((n): n is string => Boolean(n));
    expect(names.sort()).toEqual([...FOG_KEYFRAMES].sort());
  });

  it("animates clouds by transform only and the box by opacity only", () => {
    const frames = keyframeProps(nodes);
    for (const name of CLOUD_KEYFRAMES) expect([...(frames.get(name) ?? [])], name).toEqual(["transform"]);
    for (const name of FADE_KEYFRAMES) expect([...(frames.get(name) ?? [])], name).toEqual(["opacity"]);
  });

  it("names only its own keyframes, transitions nothing else and declares no filter, blend mode or backdrop blur", () => {
    expect(violations(block)).toEqual([]);
    // Non-vacuous: the box and the four clouds do name animations.
    const named = [...walk(nodes)].flatMap((n) =>
      n.kind === "rule"
        ? n.decls.filter((d) => /^animation(-name)?$/.test(d.prop)).flatMap(animationNames)
        : [],
    );
    for (const name of FOG_KEYFRAMES) expect(named, name).toContain(name);
  });

  it("keeps the only backdrop-filter in the block at none", () => {
    const backdrop = [...walk(nodes)].flatMap((n) =>
      n.kind === "rule" ? n.decls.filter((d) => d.prop.endsWith("backdrop-filter")) : [],
    );
    expect(backdrop).toEqual([{ prop: "backdrop-filter", value: "none" }]);
  });
});

/** [ids, classes + attributes + pseudo-classes, types] of one selector (no commas); the block uses no type names. */
function specificity(selector: string): [number, number, number] {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0;
  const classes =
    (selector.match(/\.[\w-]+/g)?.length ?? 0) +
    (selector.match(/\[[^\]]*\]/g)?.length ?? 0) +
    (selector.match(/(?<!:):[\w-]+/g)?.length ?? 0);
  return [ids, classes, 0];
}
const atLeast = (a: [number, number, number], b: [number, number, number]) =>
  a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] >= b[2];
const selectorsOf = (node: CssNode) => (node.kind === "rule" ? splitTop(node.selector, ",") : []);

describe("the cloud rules stay inside the fog (IN-05)", () => {
  const nodes = parse(fogBlock());

  it("scopes every [data-cloud] selector under the .ocw-fog box, never a global attribute rule", () => {
    const cloud = [...walk(nodes)].flatMap(selectorsOf).filter((s) => s.includes("[data-cloud"));
    expect(cloud.length).toBeGreaterThanOrEqual(10);
    expect(cloud.filter((s) => !/^\.ocw-fog(\[[^\]]*\])*\s/.test(s))).toEqual([]);
    // Nothing outside the marked block names a cloud.
    const outside =
      css.slice(0, css.indexOf("/* ocw-fog:start */")) + css.slice(css.indexOf("/* ocw-fog:end */"));
    expect(outside.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("[data-cloud");
  });

  it("keeps the reduced-motion stop at least as specific as every cloud animation, so it still wins", () => {
    const reduced = nodes.find(
      (n) => n.kind === "at" && n.prelude === "@media (prefers-reduced-motion: reduce)",
    );
    if (reduced?.kind !== "at") throw new Error("no reduced-motion block");
    const stops = reduced.children
      .filter((n) => n.kind === "rule" && n.decls.some((d) => d.prop === "animation" && d.value === "none"))
      .flatMap(selectorsOf)
      .filter((s) => /(\.ocw-fog__layer|\[data-cloud[^\]]*\])$/.test(s));
    expect(stops.length).toBeGreaterThan(0);
    const animated = nodes
      .filter(
        (n) =>
          n.kind === "rule" &&
          n.decls.some((d) => d.prop === "animation" && CLOUD_KEYFRAMES.some((k) => d.value.includes(k))),
      )
      .flatMap(selectorsOf);
    expect(animated.length).toBe(4);
    for (const s of animated)
      expect(
        stops.some((stop) => atLeast(specificity(stop), specificity(s))),
        `${s} vs ${stops.join(", ")}`,
      ).toBe(true);
  });
});

describe("the checker itself (controls, so the proof cannot pass vacuously)", () => {
  it("reports a keyframe that animates a layout property", () => {
    expect(violations("@keyframes ocw-fog-x { to { left: 10%; } }")).toEqual([
      "@keyframes ocw-fog-x animates left",
    ]);
  });

  it("reports a cloud keyframe that animates opacity, a filter, a blend mode and a backdrop blur", () => {
    const found = violations(`
      @keyframes ocw-fog-a { to { transform: scale(1.1); opacity: 0.5; } }
      .ocw-fog__layer { filter: blur(40px); animation: ocw-fog-a 3s infinite; }
      .ocw-fog { mix-blend-mode: screen; }
      .ocw-fog-orb { backdrop-filter: blur(8px); }
    `);
    expect(found).toEqual([
      "@keyframes ocw-fog-a animates opacity",
      ".ocw-fog__layer declares filter: blur(40px)",
      ".ocw-fog declares mix-blend-mode: screen",
      ".ocw-fog-orb declares backdrop-filter: blur(8px)",
      "blur( appears in the block",
    ]);
  });

  it("reports an unknown animation name, a variable animation and a layout transition", () => {
    const found = violations(`
      .ocw-fog { animation: other-spin 2s linear infinite; transition: width 0.2s, opacity 0.2s; }
      .ocw-fog__layer { animation: var(--a); }
    `);
    expect(found).toEqual([
      ".ocw-fog names animation other-spin not defined in the block",
      ".ocw-fog transitions width",
      ".ocw-fog__layer names animation <unverifiable: var(--a)> not defined in the block",
    ]);
  });

  it("refuses a nested rule instead of skipping it", () => {
    expect(() => parse(".ocw-fog { & .x { filter: blur(1px); } }")).toThrow(/nested rule/);
  });
});
