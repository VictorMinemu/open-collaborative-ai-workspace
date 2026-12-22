"use client";
import { type ConnectAskerView, type ConnectLanguage, type ConnectState, connectText } from "@ocw/contracts";
import { useState } from "react";
import { safeUrl } from "@/components/markdown/safe-url";
import { Button } from "@/components/ui/button";
import { useSaveAdvancedKey } from "@/lib/advanced-queries";
import type { ConnectHost } from "@/lib/connect-queries";
import { cn } from "@/lib/utils";
import { CHIP, SELECTED } from "./connect-choice";
import { BODY, copyNodes, HINT, joinNames } from "./connect-parts";
import { SealedKeyField } from "./connect-secret";

export function AdvancedKeyField({
  language,
  save,
  replace = false,
  pending = false,
}: {
  language: ConnectLanguage;
  save: ReturnType<typeof useSaveAdvancedKey>;
  replace?: boolean;
  pending?: boolean;
}) {
  const [before, after] = connectText(language, "advanced_setup").split("composio.dev");
  return (
    <SealedKeyField
      advanced
      language={language}
      busy={pending || save.isPending}
      label={connectText(language, "advanced_field")}
      cta={connectText(language, replace ? "advanced_settings_replace" : "advanced_submit")}
      error={
        save.error
          ? save.error.message === "key_rejected"
            ? copyNodes(language, "error_key_rejected", { service: "Composio" })
            : copyNodes(language, "advanced_error")
          : null
      }
      onSubmit={save.submit}
      lead={() => (
        <>
          <p className={BODY}>
            {before}
            <a
              className="underline underline-offset-2"
              href={safeUrl("https://composio.dev")}
              target="_blank"
              rel="noopener noreferrer"
            >
              composio.dev
            </a>
            {after}
          </p>
          <p className={HINT}>{copyNodes(language, "advanced_off_note")}</p>
        </>
      )}
    />
  );
}

type AdminView = Extract<ConnectAskerView, { widget: "turn_on" }>;
export function AdvancedConnectionsCard({
  host,
  view,
  shown,
}: {
  host: ConnectHost;
  view: AdminView;
  shown: ConnectState;
}) {
  const [step, setStep] = useState<"ask" | "later" | "key">("ask");
  const save = useSaveAdvancedKey(host);
  const { language, requesters, waitingCount, services } = view;
  const done = shown === "done",
    expired = shown === "expired";
  const entering = step === "key" || shown === "pending";
  const names = view.moreServices
    ? connectText(language, "advanced_more_services", { services: services.join(", ") })
    : joinNames(language, services, 0);
  return (
    <>
      <div className="grid min-w-0 gap-2 px-3.5 pb-3.5">
        {expired ? (
          <p className={BODY}>{copyNodes(language, "advanced_closed")}</p>
        ) : done ? (
          <>
            <p className="font-medium text-sm">
              {!view.savedByViewer && view.turnedOnBy
                ? copyNodes(language, "advanced_by", { name: view.turnedOnBy })
                : copyNodes(language, "advanced_done")}
            </p>
            {view.savedByViewer ? (
              <p className={BODY}>
                {copyNodes(language, "advanced_done_line", {
                  requester: requesters.first,
                  service: services[0] ?? view.service,
                })}
              </p>
            ) : null}
          </>
        ) : (
          <p className={BODY}>
            {copyNodes(language, requesters.more ? "advanced_admin_many" : "advanced_admin_single", {
              requester: requesters.first,
              n: requesters.more,
              services: names,
            })}{" "}
            {copyNodes(language, "advanced_admin_lead")}
          </p>
        )}
        <p className={HINT}>{copyNodes(language, "advanced_disclosure")}</p>
        {!expired && !done ? (
          step === "later" ? (
            <>
              <p className={BODY}>
                {copyNodes(language, waitingCount === 1 ? "advanced_still_one" : "advanced_still", {
                  n: waitingCount,
                })}
              </p>
              <Button
                type="button"
                variant="link"
                className="justify-self-start px-0 max-lg:h-11"
                onClick={() => setStep("key")}
              >
                {copyNodes(language, "advanced_start")}
              </Button>
            </>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                aria-pressed={entering}
                disabled={entering}
                className={cn(CHIP, entering && SELECTED)}
                onClick={() => setStep("key")}
              >
                {copyNodes(language, "advanced_start")}
              </Button>
              {!entering ? (
                <Button type="button" variant="outline" className={CHIP} onClick={() => setStep("later")}>
                  {copyNodes(language, "advanced_later")}
                </Button>
              ) : null}
            </div>
          )
        ) : null}
      </div>
      {entering && !expired && !done ? (
        <AdvancedKeyField language={language} save={save} pending={shown === "pending"} />
      ) : null}
    </>
  );
}
