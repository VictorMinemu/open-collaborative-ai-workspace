"use client";

import { Markdown } from "@/components/markdown/markdown";

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

/**
 * Every root but memory: a relative link has no in-app target, so its text renders without a link (D-12, UI-SPEC
 * § 5). Module-level so it is stable: `Markdown` keys its plugin list on the resolver.
 */
const NO_IN_APP_LINKS = (_href: string): string | null => null;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;

/**
 * A file that opens with YAML frontmatter (every skill's `SKILL.md`, 07.27) shows that block as YAML code: as plain
 * Markdown its `---` lines read as a rule and a setext heading. The fence is longer than any backtick run inside it.
 * Anything else is returned unchanged.
 */
export function frontmatterAsCode(text: string): string {
  const m = FRONTMATTER.exec(text);
  if (!m) return text;
  const yaml = m[1] ?? "";
  const longest = Math.max(0, ...[...yaml.matchAll(/`+/gu)].map((r) => r[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}yaml\n${yaml}\n${fence}\n${text.slice(m[0].length)}`;
}

/**
 * A Markdown file rendered (D-12, AGS3-04) through the one shared renderer only (ADR-0016): no raw HTML, links through
 * `safeUrl`, images as links. `resolveHref` is the host's in-app link resolver (memory's), stable across renders;
 * `headingLevel` continues the viewer's outline (its name is an `<h2>`, so the file's top heading is an `<h3>`). The
 * scrolling body is a region named after the file that a keyboard reaches (axe `scrollable-region-focusable`).
 */
export function MarkdownBody({
  text,
  name,
  resolveHref,
  headingLevel = 3,
}: {
  text: string;
  /** The file's name, for the region's label. */
  name?: string;
  resolveHref?: (href: string) => string | null;
  headingLevel?: HeadingLevel;
}) {
  return (
    <div
      role="region"
      aria-label={name ? `Contents of ${name}` : "File contents"}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard (axe)
      tabIndex={0}
      data-testid="markdown-body"
      className="@container scrollbar-thin min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
    >
      <div className="mx-auto w-full max-w-[760px] px-6 py-6 @max-[560px]:px-4 @max-[560px]:py-4">
        {text.trim() === "" ? (
          <p className="text-[13px] text-muted-foreground">This file is empty.</p>
        ) : (
          <Markdown
            variant="document"
            text={frontmatterAsCode(text)}
            resolveHref={resolveHref ?? NO_IN_APP_LINKS}
            headingLevel={headingLevel}
          />
        )}
      </div>
    </div>
  );
}
