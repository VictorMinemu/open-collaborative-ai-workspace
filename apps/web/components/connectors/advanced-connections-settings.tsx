"use client";
import { connectText } from "@ocw/contracts";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AdvancedKeyField } from "@/components/chat/advanced-connections-card";
import { browserLanguage } from "@/components/chat/connect-card";
import { copyNodes, HINT, joinNames } from "@/components/chat/connect-parts";
import { useModule } from "@/components/shell/module-gate";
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
      className="mx-auto grid w-full min-w-0 max-w-4xl scroll-mt-4 gap-3 px-4 py-6 sm:px-6 sm:py-8"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-base">{copyNodes(language, "advanced_title")}</h2>
        {data ? (
          <span className="rounded-full bg-muted px-2.5 py-1 font-medium text-xs" role="status">
            {connectText(language, `advanced_settings_${data.state}`, {
              host: language === "es" ? "servidor" : "server",
            })}
          </span>
        ) : null}
      </div>
      <div className="grid gap-2 rounded-lg border bg-muted/30 p-3 text-muted-foreground text-sm">
        <p>{copyNodes(language, "advanced_settings_disclosure")}</p>
        <p>{copyNodes(language, "advanced_disclosure")}</p>
      </div>
      {status.isError ? <p role="alert">{copyNodes(language, "advanced_error")}</p> : null}
      {data && data.state !== "unavailable" ? (
        <>
          {data.waitingCount > 0 ? (
            <p className="wrap-anywhere text-sm">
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
            <div className="min-w-0 rounded-lg border pt-3.5">
              <AdvancedKeyField key={data.state} language={language} save={save} replace={active} />
            </div>
          ) : null}
          <p className={HINT}>
            {copyNodes(language, "advanced_settings_it")}{" "}
            <Link className="underline underline-offset-2" href="/settings/mcp-servers">
              {language === "es" ? "Ajustes › Servidores MCP" : "Settings › MCP servers"}
            </Link>
            .
          </p>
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
    </section>
  );
}
