"use client";

import { Markdown } from "@/components/markdown/markdown";

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

/**
 * Every root but memory: a relative link has no in-app target, so its text renders without a link (D-12, UI-SPEC
 * § 5). Module-level so it is stable: `Markdown` keys its plugin list on the resolver.
 */
const NO_IN_APP_LINKS = (_href: string): string | null => null;

/**
 * A Markdown file rendered (D-12, AGS3-04) through the one shared renderer only (ADR-0016): no raw HTML, links through
 * `safeUrl`, images as links. `resolveHref` is the host's in-app link resolver (memory's), stable across renders;
 * `headingLevel` continues the viewer's outline (its name is an `<h2>`, so the file's top heading is an `<h3>`).
 */
export function MarkdownBody({
  text,
  resolveHref,
  headingLevel = 3,
}: {
  text: string;
  resolveHref?: (href: string) => string | null;
  headingLevel?: HeadingLevel;
}) {
  return (
    <div data-testid="markdown-body" className="@container scrollbar-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[760px] px-6 py-6 @max-[560px]:px-4 @max-[560px]:py-4">
        {text.trim() === "" ? (
          <p className="text-[13px] text-muted-foreground">This file is empty.</p>
        ) : (
          <Markdown
            variant="document"
            text={text}
            resolveHref={resolveHref ?? NO_IN_APP_LINKS}
            headingLevel={headingLevel}
          />
        )}
      </div>
    </div>
  );
}
