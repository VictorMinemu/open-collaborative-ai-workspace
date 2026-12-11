"use client";

import type { ImportSource } from "@ocw/contracts";
import { Info } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { IMPORT_SENTENCES } from "@/lib/import-model";

/** A step's words: plain runs and the product's own menu path in bold. */
type Segment = string | { strong: string };

/**
 * Step 2's instructions per source (UI-SPEC § 4.3, binding copy; U-23: the products' menu paths are copy, a drift is a
 * copy fix here). IDEM names no menu we can't verify.
 */
export const INSTRUCTIONS: Readonly<Record<ImportSource, ReadonlyArray<readonly Segment[]>>> = {
  chatgpt: [
    ["In ChatGPT, open ", { strong: "Settings › Data controls › Export data" }, " and confirm."],
    ["Open the email from OpenAI and download the ZIP. The link expires after 24 hours."],
    ["Drop the ZIP below."],
  ],
  claude: [
    ["On claude.ai (not the mobile app), open ", { strong: "Settings › Privacy › Export data" }, "."],
    ["Open the email from Anthropic and download the ZIP. The link expires after 24 hours."],
    ["Drop the ZIP below."],
  ],
  idem: [
    [
      "Use IDEM's export to download your memory folder as a ZIP (the folder with ",
      { strong: "memory.md" },
      ", ",
      { strong: "topics" },
      " and ",
      { strong: "jobs" },
      ").",
    ],
    ["Drop the ZIP below."],
  ],
  paste: [
    ["Copy the prompt below."],
    ["Paste it into your old assistant and send it."],
    ["Paste its whole answer here, including the END line."],
  ],
};

/** The quiet note under a source's steps (§ 4.3 "Then" column). */
export function ImportNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2 text-[12px] text-muted-foreground">
      <Info aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/**
 * "Get your {source} data" and its numbered steps (§ 4.3). The section is labelled by its `<h2>`, which takes focus
 * after a keyboard choice of the source (`headingRef`, `tabIndex={-1}`). The step box (dropzone, prompt, paste) follows
 * as `children`.
 */
export function ImportInstructions({
  source,
  headingRef,
  children,
}: {
  source: ImportSource;
  headingRef?: Ref<HTMLHeadingElement>;
  children?: ReactNode;
}) {
  const id = `import-step-${source}`;
  return (
    <section
      aria-labelledby={id}
      data-testid="import-instructions"
      data-source={source}
      className="grid gap-4"
    >
      <div className="grid gap-2">
        <h2
          id={id}
          ref={headingRef}
          tabIndex={-1}
          className="rounded-sm font-semibold text-[15px] tracking-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          {IMPORT_SENTENCES.stepHeading(source)}
        </h2>
        <ol className="grid list-decimal gap-1.5 pl-5 text-[13px] leading-5">
          {INSTRUCTIONS[source].map((step, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of steps, never reordered
            <li key={i}>
              {step.map((s, j) =>
                typeof s === "string" ? (
                  s
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: parts of one fixed sentence
                  <strong key={j} className="font-semibold">
                    {s.strong}
                  </strong>
                ),
              )}
            </li>
          ))}
        </ol>
      </div>
      {children}
    </section>
  );
}
