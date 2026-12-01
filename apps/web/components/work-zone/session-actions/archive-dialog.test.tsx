import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ARCHIVE_CONFIRM_COPY, ArchiveConfirmFooter } from "./archive-dialog";
import { useSessionActions } from "./session-actions-menu";

const archiveMutate = vi.fn();

vi.mock("@/lib/workzone-queries", async (original) => ({
  ...(await original<typeof import("@/lib/workzone-queries")>()),
  useArchiveSession: () => ({ mutate: archiveMutate, reset: () => undefined, isPending: false }),
}));

/**
 * Review WR-05 (07.13.1.1.2): Archive stops the running turn, cancels the queue and is never undone, and the shared
 * menu now offers it on every row; it asks first, in a small dialog, for the header and the rows alike.
 */

const html = (node: ReactElement) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

describe("Archive asks first (review WR-05)", () => {
  it("names the session and says what archiving does, in the app's confirm style", () => {
    expect(ARCHIVE_CONFIRM_COPY.title).toBe("Archive this session?");
    expect(ARCHIVE_CONFIRM_COPY.body("Fix login")).toBe(
      "Archiving “Fix login” stops any running turn and cancels its queued prompts. This can't be undone.",
    );
  });

  it("Cancel, then a destructive Archive session, both 44 px on phones", () => {
    const markup = html(<ArchiveConfirmFooter pending={false} onCancel={() => {}} onConfirm={() => {}} />);
    const buttons = markup.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(markup.indexOf("Cancel")).toBeLessThan(markup.indexOf("Archive session"));
    for (const b of buttons) expect(b).toContain("max-md:h-11");
    const submit = buttons.find((b) => b.includes('data-testid="archive-session-submit"')) ?? "";
    expect(submit).toContain("bg-destructive");
    // While the archive is on its way, neither button takes a second click.
    const pending = html(<ArchiveConfirmFooter pending onCancel={() => {}} onConfirm={() => {}} />);
    expect((pending.match(/<button[^>]*disabled/g) ?? []).length).toBe(2);
  });

  it("choosing Archive in the shared menu opens the confirm, it never archives at once", () => {
    let select: ((a: "archive") => void) | undefined;
    function Probe() {
      select = useSessionActions({
        id: "01a11635-d6e7-7c87-9f17-c10000000001",
        title: "Fix login",
        createdByName: "Ana",
      }).onSelect;
      return null;
    }
    html(<Probe />);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    select?.("archive");
    spy.mockRestore();
    expect(archiveMutate).not.toHaveBeenCalled();
  });
});
