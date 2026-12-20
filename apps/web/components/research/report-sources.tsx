import type { MessageResearch } from "@ocw/contracts";
import { ArrowUpRight } from "lucide-react";
import { safeUrl } from "@/components/markdown/safe-url";
import { formatDate } from "@/lib/utils";

export function sourceLabel(title: string, host: string) {
  return title && !/^https?:\/\//iu.test(title) ? title : host;
}

export function ReportSources({
  research,
  messageId,
  agentName,
}: {
  research: MessageResearch;
  messageId: string;
  agentName: string;
}) {
  const { sources, removedLinks } = research;
  return (
    <div className="grid min-w-0 gap-1.5">
      <p className="font-semibold text-[14.5px]">Sources</p>
      <ol aria-label="Sources" className="list-decimal space-y-1 pl-5 marker:text-muted-foreground">
        {sources.map(({ n, title, host, url, archivedAt }) => {
          const href = safeUrl(url);
          const label = sourceLabel(title, host);
          return (
            <li
              key={n}
              value={n}
              id={`research-${messageId}-src-${n}`}
              tabIndex={-1}
              data-testid="research-source"
              data-n={n}
              className="scroll-my-6 wrap-anywhere rounded-md px-1 py-0.5 text-[13.5px] outline-none focus:ring-2 focus:ring-ring"
            >
              {href ? (
                <a
                  href={href}
                  rel="noopener noreferrer nofollow"
                  target="_blank"
                  className="rounded-sm text-primary underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:inline-block max-lg:min-h-11 max-lg:py-3"
                >
                  {label}
                  <ArrowUpRight aria-hidden className="ml-1 inline size-3" />
                </a>
              ) : (
                label
              )}
              <span className="text-muted-foreground text-xs">
                {" "}
                — {host}
                {archivedAt ? ` · archived copy of ${formatDate(archivedAt)}` : ""}
              </span>
            </li>
          );
        })}
      </ol>
      {removedLinks > 0 && (
        <p data-testid="research-removed-links" className="wrap-anywhere text-muted-foreground text-xs">
          {removedLinks}{" "}
          {removedLinks === 1 ? `link written by ${agentName} was` : `links written by ${agentName} were`}{" "}
          removed: sources are cited by number only.
        </p>
      )}
    </div>
  );
}
