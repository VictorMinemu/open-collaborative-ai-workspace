import type { UpdateWorkZoneUserPreferencesRequest, WorkZoneUserPreferences } from "@ocw/contracts";

/**
 * Settings › Work Zone saves (07.13.1.1.3 D-05, review WR-02). Each change is one PUT of the changed key, sent only after
 * the previous one has answered, so the server applies them in the order the person made them. `shown()` is what the
 * form displays: the last saved row with every change still waiting on top. A failed save goes back to the last saved
 * row (with any later change still waiting), never to a snapshot taken when that change began.
 */
export type PreferenceSaveResult =
  | { ok: true; shown: WorkZoneUserPreferences }
  | { ok: false; error: unknown; shown: WorkZoneUserPreferences };

export function preferenceSaves(
  initial: WorkZoneUserPreferences,
  send: (patch: UpdateWorkZoneUserPreferencesRequest) => Promise<WorkZoneUserPreferences>,
) {
  let saved = initial;
  let tail: Promise<unknown> = Promise.resolve();
  const waiting: UpdateWorkZoneUserPreferencesRequest[] = [];
  const shown = (): WorkZoneUserPreferences => Object.assign({ ...saved }, ...waiting);

  return {
    shown,
    /** A saved row that arrived from elsewhere (another tab, a start that recorded the last mode). */
    confirm(row: WorkZoneUserPreferences): WorkZoneUserPreferences {
      saved = row;
      return shown();
    },
    change(patch: UpdateWorkZoneUserPreferencesRequest): Promise<PreferenceSaveResult> {
      waiting.push(patch);
      const run = tail.then(async (): Promise<PreferenceSaveResult> => {
        let failure: { error: unknown } | null = null;
        try {
          saved = await send(patch);
        } catch (error) {
          failure = { error };
        } finally {
          waiting.splice(waiting.indexOf(patch), 1);
        }
        return failure ? { ok: false, error: failure.error, shown: shown() } : { ok: true, shown: shown() };
      });
      tail = run;
      return run;
    },
  };
}
