"use client";

import { AttachmentLink } from "@ocw/contracts";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { installedObjectUrl, installedTransfer } from "@/lib/workspace-transfer";

/** The installed desktop's copy of a chat image: the member's link, redeemed through the workspace transfer. */
export async function installedChatImage(attachmentId: string, signal: AbortSignal) {
  const link = await api.get(`/api/v1/attachments/${encodeURIComponent(attachmentId)}/link`, {
    schema: AttachmentLink,
    signal,
  });
  return installedObjectUrl(link.url, signal);
}

/**
 * Where a chat image loads from. In a browser it is the API rendition as given (`webSrc`, an authorized redirect to a
 * short-lived storage URL). The installed desktop document cannot load an API path (its scheme serves only the packaged
 * assets, and its policy allows `self`, `data:` and `blob:` images only), so there the image is the original through
 * `/attachments/:id/link` and the workspace transfer, shown from an object URL: what the file viewer already does.
 * `src` is undefined while the installed copy loads; `failed` is true once it cannot. No query client is needed (the
 * lightbox renders outside any provider).
 */
export function useChatImageSrc(
  attachmentId: string | undefined,
  webSrc: string,
): { src: string | undefined; failed: boolean } {
  const installed = installedTransfer() && attachmentId !== undefined;
  const [current, setCurrent] = useState<{ id: string; url?: string }>();
  useEffect(() => {
    if (!installed || !attachmentId) return;
    const abort = new AbortController();
    let release: (() => void) | undefined;
    installedChatImage(attachmentId, abort.signal).then(
      (object) => {
        if (abort.signal.aborted) return object.release();
        release = object.release;
        setCurrent({ id: attachmentId, url: object.url });
      },
      () => {
        if (!abort.signal.aborted) setCurrent({ id: attachmentId });
      },
    );
    return () => {
      abort.abort();
      release?.();
    };
  }, [installed, attachmentId]);
  if (!installed) return { src: webSrc, failed: false };
  const mine = current?.id === attachmentId ? current : undefined;
  return { src: mine?.url, failed: !!mine && !mine.url };
}
