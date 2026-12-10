import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TimeZoneField } from "@/components/automations/schedule-builder";
import { TimeZoneSection, timeZoneDraftError } from "./time-zone-section";

/**
 * The profile's Time zone section (07.24 D-18, D-32; UI-SPEC § 10.2): the existing `TimeZoneField` with the profile's
 * ids, the line that existing reminders keep their zone, "Use this device's time zone" only when the device's known
 * zone differs, and the save error under the field. Static markup in node, as the web project's component tests do.
 */

const noop = () => {};
/** `renderToStaticMarkup` escapes the apostrophe; compare against the text people read. */
const text = (html: string) =>
  html.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

describe("TimeZoneSection", () => {
  it("shows the stored zone and the device hint when they differ", () => {
    const html = text(
      renderToStaticMarkup(
        <TimeZoneSection value="Europe/Madrid" onChange={noop} deviceZone="America/New_York" />,
      ),
    );
    expect(html).toMatch(/<input[^>]*id="profile-time-zone"/);
    expect(html).toMatch(/<input[^>]*data-testid="profile-time-zone"[^>]*value="Europe\/Madrid"/);
    expect(html).toContain('<datalist id="profile-time-zone-list"');
    expect(html).toContain('list="profile-time-zone-list"');
    expect(html).toContain("Existing reminders and tasks keep their own time zone.");
    expect(html).toMatch(
      /data-testid="profile-time-zone-device"[^>]*>Use this device's time zone \(America\/New_York\)<\/button>/,
    );
    // Its existing hint: the local time there.
    expect(html).toMatch(/It's \d{1,2}:\d{2}\s?[AP]M there now\./u);
    // Never the automation form's ids.
    expect(html).not.toContain("automation-schedule-zone");
    expect(html).not.toContain('data-testid="schedule-zone"');
  });

  it("hides the device button when the zones match or the device zone is unknown", () => {
    for (const deviceZone of ["Europe/Madrid", null, "Mars/Olympus"]) {
      const html = renderToStaticMarkup(
        <TimeZoneSection value="Europe/Madrid" onChange={noop} deviceZone={deviceZone} />,
      );
      expect(html).toContain('data-testid="profile-time-zone"');
      expect(html).not.toContain("profile-time-zone-device");
    }
  });

  it("offers the device's zone when none is stored yet", () => {
    const html = text(
      renderToStaticMarkup(<TimeZoneSection value="" onChange={noop} deviceZone="Asia/Tokyo" />),
    );
    expect(html).toContain("Use this device's time zone (Asia/Tokyo)");
  });

  it("shows the save error under the field", () => {
    const html = text(
      renderToStaticMarkup(
        <TimeZoneSection
          value="Europe/Madrid"
          onChange={noop}
          deviceZone={null}
          error="Couldn't save your time zone. Try again."
        />,
      ),
    );
    expect(html).toContain(
      '<p id="profile-time-zone-error" role="alert" class="text-[13px] text-destructive">Couldn\'t save your time zone. Try again.</p>',
    );
    expect(html).toMatch(/<input[^>]*aria-invalid="true"[^>]*aria-describedby="profile-time-zone-error"/);
  });
});

describe("timeZoneDraftError", () => {
  it("accepts an unchanged zone, unset or not, and a known new one", () => {
    expect(timeZoneDraftError("", "")).toBeUndefined();
    expect(timeZoneDraftError("Europe/Madrid", "Europe/Madrid")).toBeUndefined();
    expect(timeZoneDraftError("Europe/Madrid", "America/New_York")).toBeUndefined();
    expect(timeZoneDraftError("", "Asia/Tokyo")).toBeUndefined();
  });

  it("refuses an unknown zone and clearing a stored one", () => {
    expect(timeZoneDraftError("Europe/Madrid", "Mars/Olympus")).toBe("Pick a time zone from the list");
    expect(timeZoneDraftError("", "Europe/Madri")).toBe("Pick a time zone from the list");
    // The API stores a zone, never an empty one: a stored zone is changed, not cleared.
    expect(timeZoneDraftError("Europe/Madrid", "")).toBe("Pick a time zone from the list");
  });
});

describe("TimeZoneField", () => {
  it("keeps the automation form's ids without the new props", () => {
    const html = renderToStaticMarkup(<TimeZoneField value="Europe/Madrid" onChange={noop} />);
    expect(html).toMatch(/<input[^>]*id="automation-schedule-zone"/);
    expect(html).toContain('list="automation-schedule-zone-list"');
    expect(html).toContain('<datalist id="automation-schedule-zone-list"');
    expect(html).toContain('data-testid="schedule-zone"');
  });
});
