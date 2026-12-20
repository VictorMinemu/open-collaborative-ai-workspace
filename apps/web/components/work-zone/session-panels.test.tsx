import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PanelTabs, restoreQueueFocus, retainHiddenChoice } from "./session-panels";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));

function panel(showChanges: boolean, wide = false) {
  return renderToStaticMarkup(
    <PanelTabs
      tab="queue"
      queued={7}
      changesCount={892}
      showChanges={showChanges}
      browser={{ status: "available", live: false }}
      onTab={() => undefined}
      onClose={() => undefined}
      wide={wide}
    >
      Queue contents
    </PanelTabs>,
  ).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gu, "");
}

describe("Session panels", () => {
  it("restores the same editor and selection after its row moves between dock and sheet", () => {
    const setSelectionRange = vi.fn();
    const input = { dataset: { queueControl: "draft" }, setSelectionRange };
    const panel = {
      querySelectorAll: () => [
        { dataset: { promptId: "other" } },
        { dataset: { promptId: "original" }, querySelectorAll: () => [input] },
      ],
    } as unknown as HTMLElement;
    const saved = {
      id: "original",
      action: "draft",
      selection: { start: 2, end: 5, direction: "backward" as const },
    };
    expect(restoreQueueFocus(panel, saved)).toBe(input);
    expect(setSelectionRange).toHaveBeenCalledWith(2, 5, "backward");
    expect(restoreQueueFocus(panel, { ...saved, id: "gone" })).toBeUndefined();
  });

  it.each([true, false])("keeps Close available when the Files tab is withdrawn, wide %s", (wide) => {
    const html = renderToStaticMarkup(
      <PanelTabs
        tab="files"
        queued={0}
        changesCount={0}
        browser={undefined}
        canReadFiles={false}
        wide={wide}
        onTab={() => {}}
        onClose={() => {}}
      >
        Unavailable file name
      </PanelTabs>,
    );
    expect(html).toContain('aria-label="Close panel"');
    expect(html).toContain("Files are unavailable");
    expect(html).not.toContain("Unavailable file name");
    expect(html).not.toContain('role="tab"');
  });

  it.each([true, false])("pairs the selected tab and its only panel, wide %s", (wide) => {
    const html = panel(true, wide);
    expect(html).toContain('aria-label="Session panels"');
    expect(html.match(/role="tablist"/g)).toHaveLength(1);
    expect(html.match(/role="tab"/g)).toHaveLength(3);
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html.match(/role="tabpanel"/g)).toHaveLength(1);
    expect(html).toContain("Queue contents");
    expect(html).toContain('aria-label="Close panel"');
    expect(html).toContain('data-variant="underline"');
    expect(html).toContain("motion-reduce:transition-none");
    expect(html).toContain("overflow-y-auto");
  });

  it("keeps a withdrawn dock preference through a narrow layout without retaining a denied sheet", () => {
    expect(retainHiddenChoice("changes", false, false, true)).toBe(true);
    expect(retainHiddenChoice("changes", false, false, false)).toBe(false);
    expect(retainHiddenChoice("browser", false, false, true)).toBe(false);
  });

  it("retains only the pending phone selection until access is known", () => {
    expect(retainHiddenChoice("changes", false, true)).toBe(true);
    expect(retainHiddenChoice("changes", false, false)).toBe(false);
    expect(retainHiddenChoice("changes", true, false)).toBe(true);
    expect(retainHiddenChoice("browser", false, true)).toBe(false);
    expect(retainHiddenChoice("browser", true, true)).toBe(false);
  });

  it("never exposes the count of a hidden Changes tab", () => {
    const html = panel(false);
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    expect(html).not.toContain("892");
    expect(html).not.toContain("Changes");
    expect(html).toContain(">7<");
  });
});
