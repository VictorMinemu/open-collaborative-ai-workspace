import { isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { agentPageFor } from "../agent-section";
import { meetingsPath, resolveAgentRoute } from "../model";
import { RecordingPicker, recordingStatus } from "./meeting-input";
import { MeetingsPage } from "./meetings-page";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent/meetings",
  useSearchParams: () => new URLSearchParams(),
}));
it("uses the viewer's fixed route with or without an agent, and validates a deep link", () => {
  const route = resolveAgentRoute(["meetings"]);
  expect(meetingsPath()).toBe("/agent/meetings");
  expect(route).toEqual({ kind: "meetings", occurrenceId: null });
  const id = "00000000-0000-4000-8000-000000000001";
  expect(meetingsPath(id)).toBe("/agent/meetings/" + id);
  expect(resolveAgentRoute(["meetings", id])).toEqual({ kind: "meetings", occurrenceId: id });
  expect(resolveAgentRoute(["meetings", "other"])).toEqual({ kind: "unknown" });
  const page = agentPageFor(route, null);
  expect(isValidElement(page) && page.type).toBe(MeetingsPage);
});
it("distinguishes unavailable states and exposes a recording picker with no automatic transcription", () => {
  const statuses = [
    "ready",
    "not_transcribed",
    "partial",
    "empty",
    "too_large",
    "processing",
    "unreadable",
  ] as const;
  expect(new Set(statuses.map(recordingStatus)).size).toBe(statuses.length);
  const items = statuses.map((status, i) => ({
    id: "r" + i,
    revision: "v" + i,
    title: "Design review",
    recordedAt: "2026-11-01T13:00:00Z",
    status,
  }));
  const html = renderToStaticMarkup(<RecordingPicker items={items} onSelect={vi.fn()} busy={false} />);
  expect(html).toContain("Search recordings");
  expect(html).toContain("Design review");
  expect(html).toContain("No generated transcript");
  expect(html).not.toContain("Transcribe in Plaud");
});
