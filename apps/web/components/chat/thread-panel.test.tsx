import type { ChannelSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ThreadPanel } from "./thread-panel";

/**
 * 07.23-30 (D-06, R14, T-07.23-30-04): the right dock collapses beside a channel thread panel by watching for
 * `[data-thread-panel]`. The named thread keeps the panel attribute and its layout.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/chat/c",
  useSearchParams: () => new URLSearchParams(),
}));

const CHANNEL = { id: "01a11635-d6e7-7c87-9f17-0000000000d1", name: "general" } as unknown as ChannelSummary;

describe("the thread panel on a desktop", () => {
  it("distinguishes the thread from the channel sidebar and retains data-thread-panel", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadPanel
          channel={CHANNEL}
          rootId="01a11635-d6e7-7c87-9f17-0000000000e1"
          me={{ id: "01a11635-d6e7-7c87-9f17-0000000000a1", name: "Ana" }}
          candidates={[]}
          typers={[]}
          pending={[]}
          canPost
          onClose={() => undefined}
          onSend={() => undefined}
          onRetry={() => undefined}
          onTyping={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(
      html.startsWith(
        '<aside data-thread-panel="" aria-label="Thread" class="flex w-[min(420px,42vw)] shrink-0 flex-col border-l bg-background lg:w-[440px]">',
      ),
    ).toBe(true);
    expect(html.match(/data-thread-panel/g)).toHaveLength(1);
  });
});
