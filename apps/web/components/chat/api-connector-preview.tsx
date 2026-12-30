"use client";

import { CONNECT_COPY, type ConnectApiPreview, type ConnectLanguage, connectText } from "@ocw/contracts";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BODY, copyNodes, HINT } from "./connect-parts";

/** Where a request goes and the fixed headers it carries, as the server sends them. */
const sentAs = (method: string, { path, headers = [] }: { path: string; headers?: string[] | undefined }) =>
  [`${method} ${path}`, ...headers].join(" · ");
const addressOf = ({ host, basePath = "" }: Pick<ConnectApiPreview, "host" | "basePath">) => host + basePath;

const DISCLOSURE = "min-h-11 lg:min-h-8 justify-self-start px-0";
const VISIBLE = 5;
/** A whole service has up to 200 actions: the list scrolls inside the card, never the chat with it. */
const LONG_LIST = "max-h-72 overflow-y-auto overscroll-contain";

/**
 * ADR-0194: the address came from a model that read a page, so the person says it is right, and who it is for, before
 * the key or the sign-in goes there.
 */
export function ApiConnectorConfirm({
  api,
  language,
  checked,
  disabled,
  onChange,
}: {
  api: Pick<ConnectApiPreview, "host" | "basePath" | "signInAt">;
  language: ConnectLanguage;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  // Every address a credential goes to, not only the service's.
  const hosts = [addressOf(api), ...(api.signInAt ?? [])];
  const [before, after] =
    CONNECT_COPY[language][hosts.length > 1 ? "api_confirm_all" : "api_confirm"].split("{host}");
  return (
    <label className={cn(BODY, "flex min-h-11 min-w-0 cursor-pointer items-start gap-3 py-2 lg:min-h-8")}>
      <input
        type="checkbox"
        data-testid="api-confirm"
        className="mt-0.5 size-4 shrink-0 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0">
        {before}
        <span dir="ltr" className="font-mono break-all">
          {hosts.join(", ")}
        </span>
        {after}
      </span>
    </label>
  );
}

/** What the sign-in asks the service for. The words are the document's; what is new is never behind "Show all". */
function ApiPermissions({
  permissions,
  language,
}: {
  permissions: NonNullable<ConnectApiPreview["permissions"]>;
  language: ConnectLanguage;
}) {
  const id = useId();
  const [all, setAll] = useState(false);
  const n = permissions.length;
  if (n === 0) return <p data-testid="api-permissions">{connectText(language, "api_permissions_none")}</p>;
  const added = permissions.filter((p) => p.added);
  const sorted = [...added, ...permissions.filter((p) => !p.added)];
  const first = Math.max(VISIBLE, added.length);
  return (
    <div data-testid="api-permissions" className="grid min-w-0 gap-1">
      <p>{copyNodes(language, "api_permissions", { n })}</p>
      <ul id={id} className={cn("grid min-w-0 gap-1", all && LONG_LIST)}>
        {(all ? sorted : sorted.slice(0, first)).map((p) => (
          <li key={p.name} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <UntrustedText mono text={p.name} className="min-w-0 break-all" />
            {p.added ? (
              <Badge variant="secondary">{connectText(language, "api_permission_new")}</Badge>
            ) : null}
            {p.note ? (
              <span className="min-w-0 text-muted-foreground">
                <UntrustedText text={p.note} />
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {n > first ? (
        <Button
          type="button"
          variant="link"
          className={DISCLOSURE}
          aria-expanded={all}
          aria-controls={id}
          onClick={() => setAll(!all)}
        >
          {connectText(language, all ? "api_show_less" : "api_permissions_all", { n })}
        </Button>
      ) : null}
    </div>
  );
}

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
  const { accounts, changes } = api;
  // An update starts with what stops being as it was, then what it brings; the rest is there already.
  const marked = api.actions.some((a) => a.change);
  const actions = marked
    ? (["changed", "added", undefined] as const).flatMap((c) => api.actions.filter((a) => a.change === c))
    : api.actions;
  const n = actions.length;
  const w = actions.filter((a) => a.changesData).length;
  const [prefix, suffix] =
    CONNECT_COPY[language][api.auth === "company_sign_in" ? "api_sign_in" : "api_host"].split("{host}");
  return (
    <div data-testid="api-connector-preview" className={cn(BODY, "grid min-w-0 gap-2")}>
      <p data-testid="api-host">
        {prefix}
        <span dir="ltr" className="font-mono break-all">
          {addressOf(api)}
        </span>
        {suffix}
      </p>
      {api.signInAt ? (
        <p data-testid="api-sign-in-hosts">
          {copyNodes(language, "api_sign_in_at", { host: api.signInAt.join(", ") })}
        </p>
      ) : null}
      {api.permissions ? <ApiPermissions permissions={api.permissions} language={language} /> : null}
      {api.keyCheck ? (
        <p data-testid="api-key-check">
          {connectText(language, "api_key_check")} <UntrustedText text={api.keyCheck.title} />{" "}
          <UntrustedText mono text={sentAs("GET", api.keyCheck)} />
        </p>
      ) : null}
      {changes ? (
        <p data-testid="api-update-total">{copyNodes(language, "api_update_total", { n })}</p>
      ) : null}
      <p data-testid="api-counts" className="flex flex-wrap gap-x-4 gap-y-1">
        <span>{copyNodes(language, "api_reads", { n: n - w })}</span>
        <span>{copyNodes(language, "api_writes", { n: w })}</span>
      </p>
      {api.total && api.total > n ? (
        <p data-testid="api-partial">{copyNodes(language, "api_partial", { n, total: api.total })}</p>
      ) : null}
      <ul id={id} className={cn("grid min-w-0 gap-1", all && LONG_LIST)}>
        {(all ? actions : actions.slice(0, VISIBLE)).map((action) => (
          <li
            key={action.method + action.path + action.title}
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
          >
            <UntrustedText text={action.title} className="min-w-0" />
            {action.change ? (
              <Badge variant="secondary">{connectText(language, `api_badge_${action.change}`)}</Badge>
            ) : null}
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
        {details && api.keyIn ? <p>{copyNodes(language, "api_key_in", { name: api.keyIn })}</p> : null}
        {details ? (
          <ul className={cn("grid min-w-0 gap-1", LONG_LIST)}>
            {actions.map((action) => (
              <li key={action.method + action.path + action.title} className="min-w-0 font-mono text-xs">
                <UntrustedText mono text={sentAs(action.method, action)} />
                {action.inputs ? (
                  <span className="text-muted-foreground">
                    {" "}
                    (<UntrustedText mono text={action.inputs.join(", ")} />)
                  </span>
                ) : null}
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
      {changes?.addressesBefore ? (
        <p data-testid="api-address-before" className="font-medium">
          {copyNodes(language, "api_address_before", { host: changes.addressesBefore.join(", ") })}
        </p>
      ) : null}
      {changes?.keyMoves ? <p className="font-medium">{connectText(language, "api_key_moves")}</p> : null}
      {changes
        ? (["added", "removed", "changed"] as const).map((kind) =>
            changes[kind].length && (kind !== "added" || !marked) ? (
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
