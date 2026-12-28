import type { Attachment } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MessageAttachments } from "./attachment-grid";

/**
 * Chat images in the installed desktop (quick 261228-grd): its document cannot load an API path (`ocw-app://…/api/…`
 * answers 404), so a tile shows the original through the attachment link and the workspace transfer, as an object URL.
 * In a browser the tile keeps the API's webp rendition.
 */

const transfer = vi.hoisted(() => ({
  installed: false,
  url: undefined as string | undefined,
  failed: false,
}));
const linked = vi.hoisted(() => ({ calls: [] as Array<{ ref: string | undefined; enabled: boolean }> }));

vi.mock("@/lib/workspace-transfer", () => ({
  installedTransfer: () => transfer.installed,
  useInstalledObjectUrl: (resource?: string) =>
    transfer.installed
      ? { url: resource ? transfer.url : undefined, failed: transfer.failed }
      : { url: resource, failed: false },
}));
vi.mock("@/lib/files-queries", () => ({
  useFileLink: (locator: { ref: string } | null, opts: { enabled: boolean }) => {
    linked.calls.push({ ref: locator?.ref, enabled: opts.enabled });
    return { data: opts.enabled ? { url: "ocw-transfer://object/1" } : undefined, isError: false };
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

const render = () => renderToStaticMarkup(<MessageAttachments attachments={[PNG]} onOpenImage={() => {}} />);

beforeEach(() => {
  transfer.installed = false;
  transfer.url = undefined;
  transfer.failed = false;
  linked.calls = [];
});

describe("chat image tiles", () => {
  it("a browser loads the API rendition and asks for no link", () => {
    const html = render();
    expect(html).toMatch(new RegExp(`src="[^"]*${PNG.previewUrl}"`));
    expect(linked.calls.every((c) => !c.enabled)).toBe(true);
  });

  it("the installed desktop shows the transferred original, never an API path", () => {
    transfer.installed = true;
    transfer.url = "blob:ocw-app://workspace/1";
    const html = render();
    expect(html).toContain('src="blob:ocw-app://workspace/1"');
    expect(html).not.toContain("/preview");
    expect(linked.calls).toContainEqual({ ref: PNG.id, enabled: true });
  });

  it("the installed desktop keeps the tile empty while loading and shows the fallback when the transfer fails", () => {
    transfer.installed = true;
    expect(render()).not.toContain("<img");
    transfer.failed = true;
    const html = render();
    expect(html).not.toContain("<img");
    expect(html).toContain("image.png");
  });
});
