"use client";

import { useFileLink } from "@/lib/files-queries";
import { installedTransfer, useInstalledObjectUrl } from "@/lib/workspace-transfer";

/**
 * Where a chat image loads from. In a browser it is the API rendition as given (`webSrc`, an authorized redirect to a
 * short-lived storage URL). The installed desktop document cannot load an API path (its scheme serves only the packaged
 * assets, and its policy allows `self`, `data:` and `blob:` images only), so there the image is the original through
 * `/attachments/:id/link` and the workspace transfer, shown from an object URL: what the file viewer already does.
 * `src` is undefined while the installed copy loads; `failed` is true once it cannot.
 */
export function useChatImageSrc(
  attachmentId: string | undefined,
  webSrc: string,
): { src: string | undefined; failed: boolean } {
  const installed = installedTransfer() && attachmentId !== undefined;
  const link = useFileLink(installed ? { root: "attachment", agentId: null, ref: attachmentId } : null, {
    enabled: installed,
  });
  const object = useInstalledObjectUrl(installed ? link.data?.url : undefined);
  if (!installed) return { src: webSrc, failed: false };
  return { src: object.url, failed: link.isError || object.failed };
}
