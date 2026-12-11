"use client";

import type { Attachment } from "@ocw/contracts";
import { create } from "zustand";
import type { FileLocator } from "./file-refs";

/**
 * The shared viewer's request (07.25 D-24, D-41; UI-SPEC § 3.3.5, Viewer and focus management). A chat, a lightbox or
 * any host outside the Files page asks for a file to be shown with `requestFileViewer(locator, opener)`; the one viewer
 * host (plan 31's `FileViewerHost`) renders it and calls `closeFileViewer()` when it closes. One request at a time: a
 * new one replaces the open one. Presentation only: the viewer's source still reads the file through the API, which
 * decides whether the viewer may.
 */

export interface FileViewerOpener {
  /** The element focus returns to when the viewer closes (the file card, the menu's trigger). */
  returnFocus: HTMLElement | null;
  /** The chat the file was opened from and whether the viewer may post there: the Ask target (D-41). */
  openedFrom: { conversationId: string; title: string; canPost: boolean } | null;
  /** The chat attachment itself, the source's seed (no first read of its metadata). */
  attachment?: Attachment;
  /**
   * Opened to ask about the file (the menu's Ask about this): the host shows the viewer with its Ask composer even for
   * an image, which otherwise opens the lightbox (07.25-31).
   */
  intent?: "ask";
}

export interface FileViewerRequest {
  locator: FileLocator;
  opener: FileViewerOpener;
}

interface FileViewerRequestState {
  request: FileViewerRequest | null;
}

export const useFileViewerRequestStore = create<FileViewerRequestState>(() => ({ request: null }));

/** Shows `locator` in the shared viewer, replacing any file it shows now. */
export function requestFileViewer(locator: FileLocator, opener: FileViewerOpener): void {
  useFileViewerRequestStore.setState({ request: { locator, opener } });
}

/** Closes the shared viewer (its host calls this). */
export function closeFileViewer(): void {
  useFileViewerRequestStore.setState({ request: null });
}

/** The open request, for the viewer host, and how to close it. */
export function useFileViewerRequest(): { request: FileViewerRequest | null; close: () => void } {
  const request = useFileViewerRequestStore((s) => s.request);
  return { request, close: closeFileViewer };
}
