"use client";
import { type AdvancedStatusView, connectText } from "@ocw/contracts";
import { KeyRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AdvancedKeyField } from "@/components/chat/advanced-connections-card";
import { browserLanguage } from "@/components/chat/connect-card";
import { copyNodes, HINT, joinNames } from "@/components/chat/connect-parts";
import { useModule } from "@/components/shell/module-gate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAdvancedStatus, useSaveAdvancedKey, useTurnOffAdvanced } from "@/lib/advanced-queries";
import { useCan } from "@/lib/permissions";

const STATE_BADGE = {
  on: "success",
  needs_key: "warning",
  off: "secondary",
  unavailable: "secondary",
} as const satisfies Record<AdvancedStatusView["state"], "success" | "warning" | "secondary">;

/** Admins only (`mcp.manage`, the API decides); hidden while the Bots module is loading or off. */
export function AdvancedConnectionsSettings() {
  const allowed = useCan("mcp.manage");
  const bots = useModule("bots");
  return allowed && bots === "on" ? <AdminSettings /> : null;
}

function AdminSettings() {
  const status = useAdvancedStatus();
  const save = useSaveAdvancedKey();
  const disable = useTurnOffAdvanced();
  const [replace, setReplace] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const language = browserLanguage();
  const section = useRef<HTMLElement>(null);
  const scrolled = useRef(false);
  const settled = status.isSuccess || status.isError;
  // The section sits below lists that load on their own, so scroll once its own status has settled.
  useEffect(() => {
    if (!settled || scrolled.current || location.hash !== "#advanced") return;
    scrolled.current = true;
    section.current?.scrollIntoView({ block: "start" });
  }, [settled]);
  useEffect(() => {
    if (save.isSuccess) setReplace(false);
  }, [save.isSuccess]);
  const data = status.isError ? undefined : status.data;
  const active = data?.state === "on";
  return (
    <section
      id="advanced"
      ref={section}
      aria-labelledby="advanced-title"
      className="mx-auto w-full min-w-0 max-w-4xl scroll-mt-4 px-4 pt-2 pb-10 sm:px-6 sm:pb-12"
    >
      <div className="grid min-w-0 gap-5 rounded-xl border bg-card p-5 shadow-sm sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-[1_1_16rem] items-start gap-3 sm:gap-4">
            <span
              aria-hidden
              className="grid size-11 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand-soft-foreground"
            >
              <KeyRound className="size-5" />
            </span>
            <div className="grid min-w-0 gap-1">
              <h2 id="advanced-title" className="font-semibold text-lg tracking-tight sm:text-xl">
                {copyNodes(language, "advanced_title")}
              </h2>
              <p className="max-w-2xl text-muted-foreground text-sm">
                {copyNodes(language, "advanced_settings_lead")}
              </p>
            </div>
          </div>
          {data ? (
            <Badge variant={STATE_BADGE[data.state]} className="px-2.5 py-1 text-xs" role="status">
              {connectText(language, `advanced_settings_${data.state}`, {
                host: language === "es" ? "servidor" : "server",
              })}
            </Badge>
          ) : null}
        </div>
        <div className="grid gap-2 rounded-lg border bg-muted/40 p-4 text-muted-foreground text-sm">
          <p>
            {copyNodes(language, "advanced_disclosure")} {copyNodes(language, "advanced_settings_disclosure")}
          </p>
        </div>
        {status.isError ? <p role="alert">{copyNodes(language, "advanced_error")}</p> : null}
        {data && data.state !== "unavailable" ? (
          <>
            {data.waitingCount > 0 ? (
              <p className="wrap-anywhere rounded-lg bg-muted/60 px-4 py-3 font-medium text-sm">
                {copyNodes(
                  language,
                  data.waitingCount === 1 ? "advanced_settings_one" : "advanced_settings_waiting",
                  { n: data.waitingCount, services: joinNames(language, data.services, 0) },
                )}
              </p>
            ) : null}
            {active ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="max-lg:h-11"
                  disabled={save.isPending || disable.isPending}
                  onClick={() => {
                    save.reset();
                    setReplace(!replace);
                  }}
                >
                  {copyNodes(language, replace ? "advanced_settings_cancel" : "advanced_settings_replace")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="max-lg:h-11"
                  disabled={save.isPending || disable.isPending}
                  onClick={() => {
                    disable.reset();
                    setConfirm(true);
                  }}
                >
                  {copyNodes(language, "advanced_settings_turn_off")}
                </Button>
              </div>
            ) : null}
            {!active || replace ? (
              <div className="min-w-0 rounded-lg border bg-background pt-3.5">
                <AdvancedKeyField key={data.state} language={language} save={save} replace={active} />
              </div>
            ) : null}
            <p className={`${HINT} border-t pt-4`}>{copyNodes(language, "advanced_settings_it")}</p>
            <Dialog open={confirm} onOpenChange={setConfirm}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{copyNodes(language, "advanced_settings_confirm")}</DialogTitle>
                  <DialogDescription>{copyNodes(language, "advanced_off_note")}</DialogDescription>
                </DialogHeader>
                {disable.isError ? <p role="alert">{copyNodes(language, "advanced_error")}</p> : null}
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    className="max-lg:h-11"
                    onClick={() => setConfirm(false)}
                  >
                    {copyNodes(language, "advanced_settings_cancel")}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    className="max-lg:h-11"
                    disabled={disable.isPending}
                    onClick={() =>
                      disable.mutate(undefined, {
                        onSuccess: () => {
                          setReplace(false);
                          setConfirm(false);
                        },
                      })
                    }
                  >
                    {copyNodes(language, "advanced_settings_turn_off")}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </>
        ) : null}
      </div>
    </section>
  );
}
