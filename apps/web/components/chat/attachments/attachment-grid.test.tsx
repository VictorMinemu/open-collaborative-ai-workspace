import type { Attachment } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageAttachments } from "./attachment-grid";

const image = (n: number): Attachment => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  conversationId: "00000000-0000-4000-8000-0000000000c0",
  messageId: null,
  filename: `photo-${n}.png`,
  contentType: "image/png",
  size: 2048,
  status: "ready",
  isImage: true,
  width: 1200,
  height: 800,
  previewUrl: `/api/v1/attachments/${n}/preview`,
  largeUrl: `/api/v1/attachments/${n}/large`,
  downloadUrl: `/api/v1/attachments/${n}/download`,
  createdAt: "2026-11-11T00:00:00.000Z",
});

describe("several images in a message", () => {
  it("bring their own width, so a bubble with nothing but images does not collapse", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <MessageAttachments attachments={[image(1), image(2), image(3)]} onOpenImage={() => {}} />
      </QueryClientProvider>,
    );
    // The tiles are sized in percentages: alone in a bubble that fits its content, the grid was 8 px wide.
    const grid = html.match(/class="([^"]*\bgrid-cols-2\b[^"]*)"/)?.[1]?.split(" ") ?? [];
    expect(grid).toContain("w-[26rem]");
    expect(grid).toContain("max-w-full");
    expect(grid).not.toContain("w-full");
  });
});
