"use client";

import { isKnownTimeZone } from "@ocw/contracts";
import { TimeZoneField } from "@/components/automations/schedule-builder";
import { Button } from "@/components/ui/button";

const UNKNOWN_ZONE = "Pick a time zone from the list";

/**
 * The draft's zone error, or undefined. Only a change is checked: an unset zone left unset is fine (the browser sets
 * it), while a changed one must be a zone this runtime knows. Clearing a stored zone is refused too, since the API
 * stores a zone and never an empty one.
 */
export function timeZoneDraftError(base: string, value: string): string | undefined {
  if (value === base) return undefined;
  return isKnownTimeZone(value) ? undefined : UNKNOWN_ZONE;
}

/**
 * The card body of the profile's Time zone section (07.24 D-18, D-32; UI-SPEC § 10.2): the automation form's
 * `TimeZoneField` with the profile's ids, the line that existing reminders and tasks keep their zone, and "Use this
 * device's time zone" only when the device's known zone differs from the field. Saved by the form's Save changes.
 */
export function TimeZoneSection({
  value,
  onChange,
  deviceZone,
  error,
}: {
  value: string;
  onChange: (zone: string) => void;
  deviceZone: string | null;
  error?: string | undefined;
}) {
  const offerDevice = deviceZone !== null && deviceZone !== value && isKnownTimeZone(deviceZone);
  return (
    <div className="grid gap-2">
      <TimeZoneField
        id="profile-time-zone"
        testId="profile-time-zone"
        value={value}
        onChange={onChange}
        error={error}
      />
      <p className="text-muted-foreground text-xs">Existing reminders and tasks keep their own time zone.</p>
      {offerDevice ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="profile-time-zone-device"
          onClick={() => onChange(deviceZone)}
          className="-ml-3 justify-self-start whitespace-normal text-left text-primary-text max-lg:h-auto max-lg:min-h-11"
        >
          {`Use this device's time zone (${deviceZone})`}
        </Button>
      ) : null}
    </div>
  );
}
