"use client";

import { type MyPermissions, PUBLIC_FILE_LIMITS, type PublicFilePolicy } from "@ocw/contracts";
import { Globe } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type PrivateChange, PrivateConfirmation } from "@/components/keychain/private-confirmation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isApiError } from "@/lib/api";
import { usePermissions } from "@/lib/permissions";
import { disablePolicy, policyChange, publicPolicy } from "@/lib/public-file-queries";
import { useMe } from "@/lib/queries";

export function maySetPublicLinks(view: Pick<MyPermissions, "publicFileAdmin" | "permissions"> | undefined) {
  return (
    view?.publicFileAdmin === true &&
    view.permissions.includes("rule.manage") &&
    view.permissions.includes("account.manage")
  );
}
export function PublicPolicyControls({
  value,
  busy,
  onEnable,
  onDisable,
}: {
  value: PublicFilePolicy;
  busy: boolean;
  onEnable: (hours: number) => void;
  onDisable: () => void;
}) {
  const [hours, setHours] = useState(String(value.maxHours));
  const n = Number(hours);
  const valid = Number.isInteger(n) && n > 0 && n <= PUBLIC_FILE_LIMITS.maxHours;
  if (!value.configured) return <p>A separate download site is required.</p>;
  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-3">
      <p>
        <span className="font-medium">{value.enabled ? "On" : "Off"}</span> ·{" "}
        <bdi className="wrap-anywhere">{value.origin}</bdi>
      </p>
      <p>
        Anyone with a reviewed link can download the selected files. Only inspected Saved files written by
        their owner are eligible. Shared files, uploads and personal copies of your data are excluded.
      </p>
      <label htmlFor="public-max-hours" className="grid max-w-56 gap-1 font-medium">
        Maximum lifetime in hours
        <Input
          id="public-max-hours"
          className="max-lg:min-h-11 max-md:text-base"
          value={hours}
          type="number"
          min={1}
          max={PUBLIC_FILE_LIMITS.maxHours}
          step={1}
          aria-invalid={!valid}
          onChange={(e) => setHours(e.target.value)}
        />
      </label>
      <p className="text-muted-foreground text-xs">
        Choose 1 to 168 hours. Links default to 24 hours or the maximum, whichever is shorter.
      </p>
      {value.enabled ? (
        <p className="rounded-md border p-3">
          Disabling links or changing the lifetime ends earlier access. All existing links will stop working.
          Turning links on again will require new links.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          className="max-lg:min-h-11"
          disabled={!valid || (value.enabled && n === value.maxHours)}
          onClick={() => onEnable(n)}
        >
          {value.enabled ? "Change lifetime" : "Enable public links"}
        </Button>
        {value.enabled ? (
          <Button variant="destructive" className="max-lg:min-h-11" onClick={onDisable}>
            Disable public links
          </Button>
        ) : null}
      </div>
    </fieldset>
  );
}
function PolicyPanel({ organizationId }: { organizationId: string }) {
  const [value, setValue] = useState<PublicFilePolicy>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false),
    [missing, setMissing] = useState(false);
  const [change, setChange] = useState<PrivateChange | null>(null);
  const work = useRef<AbortController | null>(null);
  const load = useCallback((note = "") => {
    work.current?.abort();
    const next = new AbortController();
    work.current = next;
    setBusy(true);
    setMessage(note);
    setValue(undefined);
    void publicPolicy(next.signal)
      .then((result) => {
        if (!next.signal.aborted) setValue(result);
      })
      .catch((error) => {
        if (next.signal.aborted) return;
        if (isApiError(error, 403)) setMissing(true);
        else setMessage("Could not load the current policy.");
      })
      .finally(() => {
        if (!next.signal.aborted) setBusy(false);
      });
  }, []);
  useEffect(() => {
    load();
    return () => work.current?.abort();
  }, [load]);
  if (missing) return null;
  const changed = (status: number) =>
    load(
      status === 409
        ? "The policy changed elsewhere. Review the latest settings."
        : "Unable to confirm the change. Check the current policy.",
    );
  function enable(hours: number) {
    const signal = work.current?.signal;
    if (!value || !signal || signal.aborted || busy || change) return;
    setBusy(true);
    void policyChange(organizationId, value, hours)
      .then((proposed) => {
        if (signal.aborted) return;
        setBusy(false);
        setChange({
          ...proposed,
          async apply(proof: string, active: AbortSignal) {
            await proposed.apply(proof, active);
            if (!active.aborted) load("Public file link policy updated.");
          },
          onError: changed,
        });
      })
      .catch(() => {
        if (!signal.aborted) changed(0);
      });
  }
  async function disable() {
    if (!value || busy || change) return;
    work.current?.abort();
    const next = new AbortController();
    work.current = next;
    setBusy(true);
    try {
      await disablePolicy(value.revision, next.signal);
      if (!next.signal.aborted) load("Public links disabled. Previous links have stopped working.");
    } catch (error) {
      if (!next.signal.aborted) changed(isApiError(error) ? error.status : 0);
    }
  }
  return (
    <details className="scrollbar-thin mx-4 my-2 max-h-[56dvh] shrink-0 overflow-auto rounded-xl border bg-card text-sm">
      <summary className="cursor-pointer px-4 py-3 font-semibold focus-visible:ring-2 max-lg:min-h-11">
        <Globe aria-hidden className="mr-2 inline size-4" />
        Public file links
      </summary>
      <div className="grid gap-3 px-4 pb-4">
        {message ? <p role="status">{message}</p> : null}
        {value ? (
          <PublicPolicyControls
            key={value.revision}
            value={value}
            busy={busy || !!change}
            onEnable={enable}
            onDisable={() => void disable()}
          />
        ) : busy ? (
          <p role="status">Checking policy…</p>
        ) : (
          <Button variant="outline" className="max-lg:min-h-11" onClick={() => load()}>
            Try again
          </Button>
        )}
      </div>
      {change ? <PrivateConfirmation change={change} onClose={() => setChange(null)} /> : null}
    </details>
  );
}
export function PublicLinksSettings() {
  const me = useMe({ enabled: false }),
    permissions = usePermissions();
  const current = me.isError ? undefined : me.data;
  if (!current || permissions.isError || !maySetPublicLinks(permissions.data)) return null;
  return (
    <PolicyPanel key={current.sessionId + current.organization.id} organizationId={current.organization.id} />
  );
}
