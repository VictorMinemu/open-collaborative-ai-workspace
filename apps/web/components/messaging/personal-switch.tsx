"use client";
import { type ConnectLanguage, connectLanguage, type PersonalOrgSettings } from "@ocw/contracts";
import { ShieldAlert } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { usePersonalSettings, useSavePersonalSettings } from "./personal/api";
import { fill, PERSONAL_WA_COPY } from "./personal-copy";
import { Failure, Loading } from "./private";

/**
 * Phase 34 (D-01, D-06, UI-SPEC § 7): the organization's switch for personal WhatsApp, the first section of Settings →
 * Messaging for `messaging.manage` viewers. Off by default. Admins see the switch and how many people linked, never who
 * or which chats. Turning it on saves at once (each member still opts in); turning it off while people are linked asks
 * first, with the safe button focused (nothing is deleted at once and turning it back on resumes everything).
 */

/** A save the server did not take (the section reloads either way). Not in the UI-SPEC copy table: same voice. */
const SAVE_FAILED: Record<ConnectLanguage, string> = {
  es: "No se ha podido guardar. Inténtalo de nuevo.",
  en: "Couldn't save. Try again.",
};

/** The count sentence for 0, 1 and many. */
export function countLine(n: number, language: ConnectLanguage): string {
  const c = PERSONAL_WA_COPY[language];
  if (n === 0) return c["admin.countNone"];
  if (n === 1) return c["admin.countOne"];
  return fill(c["admin.countMany"], { n });
}

/** What a toggle does: save at once, or confirm first (off with linked members). */
export function switchIntent(data: PersonalOrgSettings, next: boolean): "save" | "confirm" {
  return !next && data.enabled && data.linkedCount > 0 ? "confirm" : "save";
}

/** One save at the revision the admin saw (a stale one answers 409 and the section reloads). */
export async function saveOrgSwitch(
  run: (v: {
    expectedRevision: number;
    enabled: boolean;
  }) => Promise<{ ok: true; data: unknown } | { ok: false; error: unknown } | null>,
  data: PersonalOrgSettings,
  enabled: boolean,
): Promise<boolean> {
  const outcome = await run({ expectedRevision: data.revision, enabled });
  return outcome?.ok === true;
}

export function PersonalSwitchView({
  data,
  language,
  busy,
  confirming,
  onToggle,
  onConfirmOff,
  onKeep,
}: {
  data: PersonalOrgSettings;
  language: ConnectLanguage;
  busy: boolean;
  confirming: boolean;
  onToggle: (next: boolean) => void;
  onConfirmOff: () => void;
  onKeep: () => void;
}) {
  const c = PERSONAL_WA_COPY[language];
  const ids = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const labelId = `${ids}-label`;
  const hintId = `${ids}-hint`;
  return (
    <section data-testid="whatsapp-org-switch" className="grid min-w-0 gap-4 py-6">
      <div className="grid gap-2">
        <h2 className="font-semibold text-base leading-6">{c["admin.heading"]}</h2>
        <p className="text-sm leading-5">{c["admin.body"]}</p>
      </div>
      <div className="flex gap-2 rounded-lg bg-muted/60 px-4 py-3">
        <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <p className="text-muted-foreground text-xs leading-4">{c["risk.admin"]}</p>
      </div>
      <div className="grid gap-1">
        <div className="flex min-h-11 items-center justify-between gap-4">
          <label id={labelId} htmlFor={`${ids}-switch`} className="min-w-0 font-medium text-sm">
            {c["admin.switch"]}
          </label>
          <Switch
            id={`${ids}-switch`}
            checked={data.enabled}
            disabled={busy || !data.available}
            aria-labelledby={labelId}
            aria-describedby={hintId}
            onCheckedChange={(next) => onToggle(next)}
          />
        </div>
        <p id={hintId} className="text-muted-foreground text-xs leading-4">
          {data.available ? countLine(data.linkedCount, language) : c["admin.unavailable"]}
        </p>
      </div>
      <Dialog open={confirming} onOpenChange={(open) => !open && !busy && onKeep()}>
        <DialogContent initialFocus={keepRef}>
          <DialogHeader>
            <DialogTitle>{c["admin.offTitle"]}</DialogTitle>
            <DialogDescription>{fill(c["admin.offBody"], { n: data.linkedCount })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button ref={keepRef} variant="outline" className="max-lg:h-11" disabled={busy} onClick={onKeep}>
              {c["admin.offKeep"]}
            </Button>
            <Button variant="default" className="max-lg:h-11" disabled={busy} onClick={onConfirmOff}>
              {c["admin.offAction"]}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** The wired section: the switch and the count from `GET /messaging/personal-settings`, saved through `PUT`. */
export function PersonalSwitch() {
  const [language] = useState<ConnectLanguage>(() =>
    connectLanguage(typeof navigator === "undefined" ? null : navigator.language),
  );
  const c = PERSONAL_WA_COPY[language];
  const q = usePersonalSettings();
  const save = useSavePersonalSettings();
  const [confirming, setConfirming] = useState(false);
  if (q.issue) return <Failure issue={q.issue} retry={q.reload} />;
  if (!q.data) return <Loading label={c["admin.heading"]} />;
  const data = q.data;
  const apply = async (enabled: boolean) => {
    const ok = await saveOrgSwitch(save.run, data, enabled);
    setConfirming(false);
    q.reload();
    if (ok) toast.success(enabled ? c["admin.onToast"] : c["admin.offToast"]);
    else toast.error(SAVE_FAILED[language]);
  };
  return (
    <PersonalSwitchView
      data={data}
      language={language}
      busy={save.busy}
      confirming={confirming}
      onToggle={(next) => {
        if (switchIntent(data, next) === "confirm") setConfirming(true);
        else void apply(next);
      }}
      onConfirmOff={() => void apply(false)}
      onKeep={() => setConfirming(false)}
    />
  );
}
