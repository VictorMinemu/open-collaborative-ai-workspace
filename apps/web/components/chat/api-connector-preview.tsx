"use client";

import { CONNECT_COPY, type ConnectApiPreview, type ConnectLanguage, connectText } from "@ocw/contracts";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BODY, copyNodes, HINT } from "./connect-parts";

const DISCLOSURE = "min-h-11 lg:min-h-8 justify-self-start px-0";
const VISIBLE = 5;

/** Render only the server's per-viewer preview. Action names and descriptions come from outside the workspace. */
export function ApiConnectorPreview({
  api,
  language,
}: {
  api: ConnectApiPreview;
  language: ConnectLanguage;
}) {
  const id = useId();
  const [all, setAll] = useState(false);
  const [details, setDetails] = useState(false);
  const { actions, accounts, changes } = api;
  const n = actions.length;
  const w = actions.filter((a) => a.changesData).length;
  const [prefix, suffix] =
    CONNECT_COPY[language][api.auth === "company_sign_in" ? "api_sign_in" : "api_host"].split("{host}");
  const count = n === 1 ? (w ? "api_one_write" : "api_one_read") : w === 1 ? "api_count_write" : "api_count";
  return (
    <div data-testid="api-connector-preview" className={cn(BODY, "grid min-w-0 gap-2")}>
      <p data-testid="api-host">
        {prefix}
        <span dir="ltr" className="font-mono break-all">
          {api.host}
        </span>
        {suffix}
      </p>
      <p>{copyNodes(language, count, { n, w })}</p>
      <ul id={id} className="grid min-w-0 gap-1">
        {(all ? actions : actions.slice(0, VISIBLE)).map((action) => (
          <li
            key={action.method + action.path + action.title}
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
          >
            <UntrustedText text={action.title} className="min-w-0" />
            {action.changesData ? (
              <Badge variant="warning">{connectText(language, "api_badge")}</Badge>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-x-4">
        {n > VISIBLE ? (
          <Button
            type="button"
            variant="link"
            className={DISCLOSURE}
            aria-expanded={all}
            aria-controls={id}
            onClick={() => setAll(!all)}
          >
            {connectText(language, all ? "api_show_less" : "api_show_all", { n })}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="link"
          className={DISCLOSURE}
          aria-expanded={details}
          aria-controls={id + "-details"}
          onClick={() => setDetails(!details)}
        >
          {connectText(language, "api_details")}
          <ChevronDown aria-hidden className={cn("size-3", details && "rotate-180")} />
        </Button>
      </div>
      <div id={id + "-details"} hidden={!details}>
        {details ? (
          <ul className="grid min-w-0 gap-1">
            {actions.map((action) => (
              <li key={action.method + action.path + action.title} className="min-w-0 font-mono text-xs">
                <UntrustedText mono text={action.method + " " + action.path} />
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {w > 0 ? <p>{connectText(language, "api_write_notice")}</p> : null}
      {api.outsideContent ? (
        <p className={HINT}>
          {api.sourceHost
            ? copyNodes(language, "api_outside", { source: api.sourceHost })
            : connectText(language, "api_unknown_source")}
        </p>
      ) : null}
      {[...new Set(api.warnings)].map((code) => (
        <p className={HINT} key={code}>
          {connectText(language, `api_${code}`)}
        </p>
      ))}
      {changes
        ? (["added", "removed", "changed"] as const).map((kind) =>
            changes[kind].length ? (
              <p key={kind}>
                <span className="font-medium">{connectText(language, `api_${kind}`)}</span>{" "}
                <UntrustedText text={changes[kind].join(", ")} />
              </p>
            ) : null,
          )
        : null}
      {accounts?.own ? <p>{copyNodes(language, "api_own", { n: accounts.own })}</p> : null}
      {accounts?.managed.length ? (
        <p>
          {copyNodes(language, "api_moves", {
            list: accounts.managed.map((a) => `${a.label} (${a.audienceLabel})`).join(", "),
          })}
        </p>
      ) : null}
    </div>
  );
}
