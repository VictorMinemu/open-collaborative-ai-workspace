import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Phase 35 (D-06, D-13, UI-SPEC § 2.1, § 2.4): the stage's motion is cheap on phones. A pure, static proof over the
 * marked block of `globals.css` (between `ocw-stage:start` and `ocw-stage:end`), a sibling of `fog-motion.test.ts`
 * (the phase 33 fog block is at its byte budget and untouched): its keyframes animate only `transform` and `opacity`,
 * every animation it names is its own or 33's `ocw-fog-out`, nothing transitions another property, no rule declares a
 * filter, a blend mode or a backdrop-filter, reduced motion stops every animation, and forced colours and print hide the
 * glow. A failure means the CSS changes, never these rules.
 */

const css = readFileSync(join(__dirname, "../../../../app/globals.css"), "utf8");
const START = "/* ocw-stage:start */";
const END = "/* ocw-stage:end */";
const BUDGET = 1228; // 1.2 KB (UI-SPEC § 2.1)

function stageBlock(): string {
  const start = css.indexOf(START);
  const end = css.indexOf(END);
  if (start < 0 || end < start) throw new Error("no ocw-stage:start / ocw-stage:end block in globals.css");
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

/** A small brace-matching scanner; a nested rule inside a plain rule is refused, so nothing hides from the checks. */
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

const ALLOWED = new Set(["transform", "opacity"]);
const STAGE_KEYFRAMES = ["ocw-stage-in", "ocw-stage-glow"];
/** 33's fade-out, reused by name (UI-SPEC § 2.1): no new keyframe for the leave. */
const BORROWED = new Set(["ocw-fog-out"]);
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

function animationNames(decl: Decl): string[] {
  if (/var\(|cubic-bezier\(|steps\(/.test(decl.value)) return [`<unverifiable: ${decl.value}>`];
  return splitTop(decl.value, ",").flatMap((one) =>
    one.split(/\s+/).filter((t) => t && !ANIMATION_KEYWORDS.has(t) && !/^-?[\d.]+(m?s)?$/.test(t)),
  );
}

/** Every rule the stage motion contract forbids, as readable lines; empty when the CSS keeps it. */
function violations(source: string): string[] {
  const nodes = parse(source);
  const found: string[] = [];
  const frames = keyframeProps(nodes);
  for (const [name, props] of frames) {
    for (const prop of props) if (!ALLOWED.has(prop)) found.push(`@keyframes ${name} animates ${prop}`);
  }
  for (const node of walk(nodes)) {
    if (node.kind !== "rule") continue;
    for (const d of node.decls) {
      if (d.prop === "animation" || d.prop === "animation-name") {
        for (const name of animationNames(d)) {
          if (!frames.has(name) && !BORROWED.has(name))
            found.push(`${node.selector} names animation ${name} not defined in the block`);
        }
      }
      if (d.prop === "transition" || d.prop === "transition-property") {
        for (const one of splitTop(d.value, ",")) {
          const prop = d.prop === "transition" ? (one.split(/\s+/)[0] ?? "") : one;
          if (!ALLOWED.has(prop)) found.push(`${node.selector} transitions ${prop}`);
        }
      }
      if (FORBIDDEN.includes(d.prop)) found.push(`${node.selector} declares ${d.prop}: ${d.value}`);
    }
  }
  if (/blur\(/.test(source.replace(/\/\*[\s\S]*?\*\//g, ""))) found.push("blur( appears in the block");
  return found;
}

/** [ids, classes + attributes + pseudo-classes, types] of one selector (no commas). */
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
const ruleFor = (nodes: CssNode[], selector: string) =>
  nodes.find((n) => n.kind === "rule" && selectorsOf(n).includes(selector));
const decl = (node: CssNode | undefined, prop: string) =>
  node?.kind === "rule" ? node.decls.find((d) => d.prop === prop)?.value : undefined;

describe("the stage block's place and budget (UI-SPEC § 2.1)", () => {
  it("exists once, after the fog block", () => {
    expect(css.split(START).length - 1).toBe(1);
    expect(css.split(END).length - 1).toBe(1);
    expect(css.indexOf(START)).toBeGreaterThan(css.indexOf("/* ocw-fog:end */"));
  });

  it("stays within 1,228 bytes", () => {
    const bytes = Buffer.byteLength(stageBlock(), "utf8");
    expect(bytes, `the ocw-stage block is ${bytes} bytes`).toBeLessThanOrEqual(BUDGET);
  });
});

describe("the stage block's motion contract (UI-SPEC § 2.1, § 2.4)", () => {
  const nodes = parse(stageBlock());

  it("defines exactly ocw-stage-in and ocw-stage-glow, animating only opacity and transform", () => {
    const frames = keyframeProps(nodes);
    expect([...frames.keys()].sort()).toEqual([...STAGE_KEYFRAMES].sort());
    for (const name of STAGE_KEYFRAMES) {
      expect([...(frames.get(name) ?? [])].sort(), name).toEqual(["opacity", "transform"]);
    }
  });

  it("names only its own keyframes or ocw-fog-out, transitions nothing else and declares no filter or blend mode", () => {
    expect(violations(stageBlock())).toEqual([]);
  });

  it("draws the glow from --fog-glow, settles the clouds and fades by reusing ocw-fog-out", () => {
    const glow = ruleFor(nodes, ".ocw-stage__glow");
    expect(decl(glow, "background")).toBe("radial-gradient(closest-side, var(--fog-glow), transparent)");
    expect(decl(glow, "opacity")).toBe("0");
    expect(decl(glow, "pointer-events")).toBe("none");
    expect(
      decl(ruleFor(nodes, '.ocw-stage[data-phase="settle"] .ocw-fog__layer'), "animation-play-state"),
    ).toBe("paused");
    expect(decl(ruleFor(nodes, '.ocw-stage[data-phase="settle"] .ocw-stage__glow'), "animation")).toMatch(
      /^ocw-stage-glow 500ms ease-out both$/,
    );
    expect(decl(ruleFor(nodes, ".ocw-stage[data-leaving]"), "animation")).toBe(
      "ocw-fog-out 600ms ease-out 300ms both",
    );
  });

  it("stops every animation under reduced motion with a rule at least as specific", () => {
    const reduced = nodes.find(
      (n) => n.kind === "at" && n.prelude === "@media (prefers-reduced-motion: reduce)",
    );
    if (reduced?.kind !== "at") throw new Error("no reduced-motion block");
    const stops = reduced.children
      .filter((n) => n.kind === "rule" && n.decls.some((d) => d.prop === "animation" && d.value === "none"))
      .flatMap(selectorsOf);
    const animated = nodes
      .filter((n) => n.kind === "rule" && n.decls.some((d) => d.prop === "animation" && d.value !== "none"))
      .flatMap(selectorsOf);
    expect(animated.length).toBe(2);
    for (const s of animated) {
      expect(
        stops.some((stop) => atLeast(specificity(stop), specificity(s))),
        `${s} vs ${stops.join(", ")}`,
      ).toBe(true);
    }
  });

  it("hides the glow in forced colours and print", () => {
    const hide = nodes.find(
      (n) => n.kind === "at" && /print/.test(n.prelude) && /forced-colors: active/.test(n.prelude),
    );
    if (hide?.kind !== "at") throw new Error("no print / forced-colors block");
    expect(decl(ruleFor(hide.children, ".ocw-stage__glow"), "display")).toBe("none");
  });
});

describe("the checker itself (controls, so the proof cannot pass vacuously)", () => {
  it("reports a layout or colour keyframe, a filter, a blend mode and a backdrop blur", () => {
    const found = violations(`
      @keyframes ocw-stage-in { to { height: 10px; background-color: red; } }
      .ocw-stage__glow { filter: blur(40px); animation: ocw-stage-in 1s; }
      .ocw-stage { mix-blend-mode: screen; backdrop-filter: none; }
    `);
    expect(found).toEqual([
      "@keyframes ocw-stage-in animates height",
      "@keyframes ocw-stage-in animates background-color",
      ".ocw-stage__glow declares filter: blur(40px)",
      ".ocw-stage declares mix-blend-mode: screen",
      ".ocw-stage declares backdrop-filter: none",
      "blur( appears in the block",
    ]);
  });

  it("reports an unknown animation, a variable animation and a width transition", () => {
    const found = violations(`
      .ocw-stage { animation: ocw-fog-in 1s; transition: width 0.2s, opacity 0.2s; }
      .ocw-stage__glow { animation: var(--a); }
    `);
    expect(found).toEqual([
      ".ocw-stage names animation ocw-fog-in not defined in the block",
      ".ocw-stage transitions width",
      ".ocw-stage__glow names animation <unverifiable: var(--a)> not defined in the block",
    ]);
  });

  it("refuses a nested rule instead of skipping it", () => {
    expect(() => parse(".ocw-stage { & .x { filter: blur(1px); } }")).toThrow(/nested rule/);
  });
});
