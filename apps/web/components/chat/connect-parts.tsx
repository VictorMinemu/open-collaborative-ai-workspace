"use client";

import {
  CONNECT_COPY,
  type ConnectAudienceLine,
  type ConnectCopyKey,
  type ConnectErrorCode,
  type ConnectLanguage,
  type ConnectSource,
  connectText,
} from "@ocw/contracts";
import { createElement, Fragment, type ReactNode } from "react";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import { CARD_ACTIONS } from "@/components/chat/agent-card-styles";
import { isApiError } from "@/lib/api";
import { UnsafeAuthorizeUrlError } from "@/lib/connect-queries";
import { cn } from "@/lib/utils";

/**
 * The connect card's shared parts (07.41 D-05; UI-SPEC "Shared card anatomy"): copy rows as nodes, audience lines, the
 * error key of a failed card or a refused tap, the service monogram and the card's class constants. `connect-card.tsx`,
 * `connect-choice.tsx`, `connect-secret.tsx` and 07.43's advanced-connections card all import them from here.
 */

export type Vars = Readonly<Record<string, string | number>>;

/** One copy row as nodes: the template's words as they are, each value through `untrustedNodes`, numbers tabular. */
export function copyNodes(language: ConnectLanguage, key: ConnectCopyKey, vars: Vars = {}): ReactNode {
  const template = CONNECT_COPY[language][key];
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of template.matchAll(/\{([a-z]+)\}/g)) {
    const at = m.index ?? 0;
    if (at > last) out.push(template.slice(last, at));
    const name = m[1] ?? "";
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    n += 1;
    out.push(
      value === undefined ? (
        m[0]
      ) : typeof value === "number" ? (
        <span key={n} className="tabular-nums">
          {value}
        </span>
      ) : (
        <Fragment key={n}>{untrustedNodes(value)}</Fragment>
      ),
    );
    last = at + m[0].length;
  }
  if (last < template.length) out.push(template.slice(last));
  return createElement(Fragment, null, ...out);
}

/** "Soporte", "Soporte and Ventas", "Ana, Luis and 3 more" (at most 3 names, then how many more). */
export function joinNames(language: ConnectLanguage, names: readonly string[], more: number): string {
  if (more > 0) return connectText(language, "names_and_more", { names: names.join(", "), n: more });
  if (names.length <= 1) return names[0] ?? "";
  return connectText(language, "names_and", {
    first: names.slice(0, -1).join(", "),
    last: names[names.length - 1] ?? "",
  });
}

/** Who can use it, as one line ("Only you can use it", "For Soporte · 4 people"). */
export function audienceLine(language: ConnectLanguage, line: ConnectAudienceLine): ReactNode {
  const names = joinNames(language, line.names, line.more);
  switch (line.kind) {
    case "me":
      return copyNodes(language, "audience_me");
    case "company":
      return line.people === null
        ? copyNodes(language, "who_company")
        : copyNodes(language, "audience_company", { n: line.people });
    case "teams":
      return line.people === null
        ? copyNodes(language, "audience_people", { names })
        : copyNodes(language, "audience_teams", { names, n: line.people });
    case "people":
      return copyNodes(language, "audience_people", { names });
    case "bot":
      return copyNodes(language, "audience_bot", { name: line.names[0] ?? "" });
  }
}

/** The audience as a name inside a receipt sentence ("Soporte", "whole company"). */
export function audienceNames(language: ConnectLanguage, line: ConnectAudienceLine): string {
  if (line.kind === "company") {
    const words = connectText(language, "who_company");
    return words.charAt(0).toLocaleLowerCase(language) + words.slice(1);
  }
  return joinNames(language, line.names, line.more);
}

export const HINT = "break-words text-muted-foreground text-xs leading-4";
export const BODY = "break-words text-[13px] leading-5";
export { CARD_ACTIONS as FOOTER } from "@/components/chat/agent-card-styles";
/** A widget's own padding, or none where the chat's compact frame already insets it (ADR-0163). */
export const bodyOf = (compact: boolean) => cn("grid min-w-0 gap-2", !compact && "px-3.5 pb-3.5");
/** A widget's actions: the footer band, or a plain row under the text in the compact frame. */
export const footerOf = (compact: boolean) =>
  compact ? "mt-2 flex flex-wrap items-center gap-2" : CARD_ACTIONS;
/** The footer's button row: right-aligned inline, stacked full width with the primary on top at 390. */
export const FOOTER_ROW =
  "flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 max-sm:flex-col-reverse max-sm:items-stretch";
/** A footer action's touch rule (44 px below 1024 px, full width on phones). */
export const ACTION = "max-sm:w-full max-lg:h-11";

/** The error a failed card or a refused tap reads: the server's code, or the browser's own (offline, unsafe address). */
export function errorKey(code: ConnectErrorCode | "offline"): ConnectCopyKey {
  return `error_${code}`;
}

/** The browser's own reason a tap did not go through, or null when the server's card says why. */
export function localErrorOf(err: unknown): ConnectErrorCode | "offline" | null {
  if (!err) return null;
  if (err instanceof UnsafeAuthorizeUrlError) return "insecure_install";
  if (isApiError(err, 0) || (typeof navigator !== "undefined" && navigator.onLine === false))
    return "offline";
  return null;
}

/** The service's monogram: its first letter on a muted tile, never brand colours (untrusted registry data). */
export function Monogram({ service }: { service: string }) {
  const letter = [...service.trim()][0]?.toLocaleUpperCase() ?? "?";
  return (
    <span
      aria-hidden
      data-testid="connect-monogram"
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-muted font-medium text-foreground text-xs"
    >
      {letter}
    </span>
  );
}

/** ADR-0182: where the service comes from (official, Composio, the company or the public list), before the person acts. */
export function SourceLine({
  id,
  language,
  source,
}: {
  id?: string;
  language: ConnectLanguage;
  source: ConnectSource;
}) {
  return (
    <p id={id} data-testid="connect-source" className={HINT}>
      {connectText(language, `source_${source}`)}
    </p>
  );
}

/**
 * 07.41-15 review: a public-list (unreviewed) install's whole filled host, the namespace the public list verified and
 * "not reviewed", shown on its sign-in and key cards before the person acts. It wraps, never truncates.
 */
export function UnreviewedLine({
  id,
  language,
  unreviewed,
}: {
  id?: string;
  language: ConnectLanguage;
  unreviewed: { host: string; publisher: string };
}) {
  return createElement(
    "p",
    { id, "data-testid": "connect-unreviewed", className: `${HINT} wrap-anywhere` },
    connectText(language, "registry_option_detail", {
      host: unreviewed.host,
      publisher: unreviewed.publisher,
    }),
  );
}
