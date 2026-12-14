import { Info } from "lucide-react";

export function OffBanner({ direct = false }: { direct?: boolean }) {
  if (direct)
    return (
      <li
        id="web-direct-off"
        data-testid="web-direct-off"
        className="flex items-start gap-2 px-4 py-3 text-muted-foreground text-[13px]"
      >
        <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="wrap-anywhere">
          Direct sources are off on this server (<code>OCW_WEB_DIRECT_SOURCES=off</code>).
        </span>
      </li>
    );
  return (
    <div
      id="web-off-banner"
      role="status"
      data-testid="web-off-banner"
      className="flex gap-2 rounded-xl border bg-muted/40 px-4 py-3"
    >
      <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <p className="font-semibold text-sm">Web search is off on this server</p>
        <p className="mt-0.5 wrap-anywhere text-[13px]">
          The server's settings turn it off (<code>OCW_WEB_RESEARCH=off</code>). Bots and AI chats can't
          search or read the web. Ask whoever runs the server to turn it on.
        </p>
      </div>
    </div>
  );
}
