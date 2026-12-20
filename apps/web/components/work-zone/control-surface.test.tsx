import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControlChip, ControlSurface, surfacePositioning } from "./control-surface";

/**
 * The composer's chip surface (D-16) and the New session chips (07.22 UI-SPEC R3): a desktop popover opens above its
 * chip unless the caller asks for below, so the New session chips never cover the prompt. The phone sheet is the same
 * either way. Rendered in node (no DOM): the popover's positioner lives in a portal, so its placement is checked
 * through the one helper the component passes to it.
 */

describe("surfacePositioning", () => {
  it("opens above the chip by default, so the composer is unchanged", () => {
    expect(surfacePositioning()).toEqual({
      side: "top",
      align: "start",
      sideOffset: 8,
      collisionPadding: 12,
    });
  });

  it("opens below the chip when asked, keeping the alignment and offsets", () => {
    expect(surfacePositioning("bottom")).toEqual({
      side: "bottom",
      align: "start",
      sideOffset: 8,
      collisionPadding: 12,
    });
    expect(surfacePositioning("bottom", "center")).toEqual({
      side: "bottom",
      align: "center",
      sideOffset: 8,
      collisionPadding: 12,
    });
  });
});

describe("ControlSurface", () => {
  it("keeps composer controls at least 44 px on small screens", () => {
    const chip = renderToStaticMarkup(<ControlChip>Model</ControlChip>);
    expect(chip).toContain("max-lg:min-h-11");
    expect(chip).toContain("max-lg:min-w-11");
  });

  it("renders its chip with or without a side", () => {
    for (const side of [undefined, "top", "bottom"] as const) {
      const html = renderToStaticMarkup(
        <ControlSurface
          trigger={<button type="button" data-testid="chip-model" />}
          title="Model"
          testId="model-surface"
          open={false}
          onOpenChange={() => undefined}
          {...(side ? { side } : {})}
        >
          <p>options</p>
        </ControlSurface>,
      );
      expect(html).toContain('data-testid="chip-model"');
      expect(html).not.toContain("options");
    }
  });
});
