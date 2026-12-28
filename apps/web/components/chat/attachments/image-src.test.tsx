import type { Attachment } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MessageAttachments } from "./attachment-grid";
import { installedChatImage } from "./image-src";

/**
 * Chat images in the installed desktop (quick 261228-grd): its document cannot load an API path (`ocw-app://…/api/…`
 * answers 404), so a tile and the lightbox show the original through the attachment link and the workspace transfer,
 * as an object URL. In a browser they keep the API's webp renditions (the lightbox's browser path: viewer-bodies.test.tsx).
 */

const env = vi.hoisted(() => ({ installed: false, calls: [] as string[] }));

vi.mock("@/lib/workspace-transfer", () => ({
  installedTransfer: () => env.installed,
  installedObjectUrl: async (resource: string) => {
    env.calls.push(`object ${resource}`);
    return { url: "blob:ocw-app://workspace/1", release: () => env.calls.push("release") };
  },
}));
vi.mock("@/lib/api", () => ({
  api: {
    get: async (path: string) => {
      env.calls.push(`get ${path}`);
      return {
        url: "ocw-transfer://object/00000000-0000-4000-8000-0000000000e1",
        expiresAt: "2026-12-28T12:00:00Z",
      };
    },
  },
}));

const PNG: Attachment = {
  id: "00000000-0000-4000-8000-0000000000c1",
  conversationId: "00000000-0000-4000-8000-000000000002",
  messageId: "00000000-0000-4000-8000-0000000000f1",
  filename: "image.png",
  contentType: "image/png",
  size: 253_678,
  status: "ready",
  isImage: true,
  width: 1200,
  height: 800,
  previewUrl: "/api/v1/attachments/00000000-0000-4000-8000-0000000000c1/preview",
  largeUrl: "/api/v1/attachments/00000000-0000-4000-8000-0000000000c1/large",
  downloadUrl: "/api/v1/attachments/00000000-0000-4000-8000-0000000000c1/download",
  createdAt: "2026-12-28T11:48:00.000Z",
};

const tile = () => renderToStaticMarkup(<MessageAttachments attachments={[PNG]} onOpenImage={() => {}} />);

beforeEach(() => {
  env.installed = false;
  env.calls = [];
});

describe("chat images", () => {
  it("a browser loads the API rendition", () => {
    expect(tile()).toMatch(new RegExp(`src="[^"]*${PNG.previewUrl}"`));
  });

  it("the installed desktop never points an image at an API path", () => {
    env.installed = true;
    expect(tile()).not.toContain("/api/v1/attachments");
  });

  it("the installed copy is the member's link redeemed through the workspace transfer", async () => {
    env.installed = true;
    const object = await installedChatImage(PNG.id, new AbortController().signal);
    expect(object.url).toBe("blob:ocw-app://workspace/1");
    expect(env.calls).toEqual([
      `get /api/v1/attachments/${PNG.id}/link`,
      "object ocw-transfer://object/00000000-0000-4000-8000-0000000000e1",
    ]);
  });
});
