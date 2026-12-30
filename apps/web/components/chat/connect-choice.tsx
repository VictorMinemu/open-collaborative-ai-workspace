"use client";

import {
  type ConnectAskerView,
  type ConnectChoiceQuestion,
  type ConnectCopyKey,
  type ConnectLanguage,
  type ConnectOption,
  type ConnectState,
  connectText,
} from "@ocw/contracts";
import { Check } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import {
  CONNECT_OPTIONS_DEBOUNCE_MS,
  type ConnectHost,
  useConnectChoose,
  useConnectOptions,
} from "@/lib/connect-queries";
import { useDebounced } from "@/lib/search-queries";
import { cn } from "@/lib/utils";
import {
  ACTION,
  BODY,
  bodyOf,
  copyNodes,
  errorKey,
  FOOTER_ROW,
  footerOf,
  HINT,
  localErrorOf,
  Monogram,
} from "./connect-parts";

/**
 * W1, choice buttons (07.41 D-03, R-03, R-06; UI-SPEC W1): who it is for, which team, which mailbox, which service.
 * A single choice is a row of chips where one tap is the decision (no Continue). A multi-select (teams or people) is a
 * searchable checklist whose selections stay pinned at the top; its footer commit is the sign-in itself when sign-in is
 * next (one tap, hash-bound to the audience), else "Continue with n". Only the card's opaque option ids go back to the
 * server, never a label. Every word comes from `CONNECT_COPY`; labels and details are untrusted text.
 */

type ChoiceView = Extract<ConnectAskerView, { widget: "choice" }>;

/** The copy row each question reads. */
const QUESTION: Record<ConnectChoiceQuestion, ConnectCopyKey> = {
  who_for: "who_for",
  which_team: "which_team",
  which_people: "which_people",
  which_mailbox: "which_mailbox",
  which_account: "which_account",
  which_service: "which_service",
  which_workspace: "which_workspace",
  over_reach: "over_reach",
  nothing_selectable: "nothing_selectable",
  registry_off_ask_admin: "registry_off_ask_admin",
  keeps_own_use: "keeps_own_use",
  which_bot: "which_bot",
  use_service: "use_service",
  allow_service: "allow_service",
};

/** The question; "Which Soporte?" when every option of a single team choice shares one name (the server's `named`). */
function questionNodes(language: ConnectLanguage, view: ChoiceView): ReactNode {
  if (view.question === "which_team" && view.named)
    return copyNodes(language, "which_named", { name: view.named });
  return copyNodes(language, QUESTION[view.question], { service: view.service });
}

/** The checklist's rows: the selection first (in the order picked), then the current matches not already selected. */
export function checklistRows(
  selected: readonly ConnectOption[],
  results: readonly ConnectOption[],
): ConnectOption[] {
  const picked = new Set(selected.map((o) => o.id));
  return [...selected, ...results.filter((o) => !picked.has(o.id))];
}

/** The error line of a failed card or a refused tap, and whether the widget is offered again. */
function errorLineOf(view: ChoiceView, shown: ConnectState, err: unknown, busy: boolean) {
  const serverError = shown === "failed" && !busy ? (view.error ?? null) : null;
  const local = busy ? null : localErrorOf(err);
  const code = local ?? serverError?.code ?? null;
  const canRetry = serverError === null || serverError.retryable || local !== null;
  const line =
    code === null ? null : (
      <p data-testid="connect-error" className={BODY}>
        {copyNodes(view.language, errorKey(code), { service: view.service })}
      </p>
    );
  return { line, canRetry };
}

export const CHIP =
  "h-auto min-h-8 max-w-full whitespace-normal rounded-full px-3 py-1 text-left font-medium text-[13px] leading-5 max-lg:min-h-11";
export const SELECTED =
  "border-primary bg-primary/5 text-primary-text disabled:opacity-100 data-disabled:opacity-100";

const ACCOUNT_QUESTIONS: ReadonlySet<ChoiceView["question"]> = new Set(["which_mailbox", "which_account"]);

/** Single choice: one chip tap is one audited call. */
function SingleChoice({
  host,
  view,
  shown,
  compact,
}: {
  host: ConnectHost;
  view: ChoiceView;
  shown: ConnectState;
  compact: boolean;
}) {
  const language = view.language;
  const questionId = useId();
  const choose = useConnectChoose(host);
  const busy = shown === "pending" || choose.isPending || choose.isSuccess;
  const { line, canRetry } = errorLineOf(view, shown, choose.error, busy);
  const pressedId =
    choose.isPending || choose.isSuccess
      ? (choose.variables?.optionIds[0] ?? null)
      : shown === "pending"
        ? (view.selectedIds[0] ?? null)
        : null;

  return (
    <div className={bodyOf(compact)} aria-busy={busy || undefined}>
      <p id={questionId} tabIndex={-1} className={cn(BODY, "outline-none")}>
        {questionNodes(language, view)}
      </p>
      {line}
      {canRetry ? (
        <div role="group" aria-labelledby={questionId} className="flex min-w-0 flex-wrap gap-2">
          {view.options.map((option) => {
            const pressed = option.id === pressedId;
            return (
              <Button
                key={option.id}
                type="button"
                variant="outline"
                data-testid={`connect-chip-${option.id}`}
                aria-pressed={pressed}
                disabled={busy}
                onClick={() =>
                  choose.mutate({
                    requestId: view.requestId,
                    actionHash: view.actionHash,
                    optionIds: [option.id],
                  })
                }
                className={cn(CHIP, pressed && SELECTED)}
              >
                {pressed ? (
                  <>
                    <Check data-testid="connect-chip-check" aria-hidden className="size-3.5" />
                    <Spinner className="size-3.5 motion-reduce:animate-none" />
                  </>
                ) : null}
                <span className="min-w-0 break-words">{untrustedNodes(option.label)}</span>
                {option.detail ? (
                  // A detail may be a whole host: it wraps anywhere and is never truncated, so its right end (the
                  // registrable domain) always shows (07.41-15 review).
                  <span
                    data-testid={`connect-chip-detail-${option.id}`}
                    className="min-w-0 wrap-anywhere font-normal text-muted-foreground text-xs leading-4"
                  >
                    <span aria-hidden>· </span>
                    {untrustedNodes(option.detail)}
                  </span>
                ) : null}
              </Button>
            );
          })}
        </div>
      ) : null}
      {canRetry && view.total > view.options.length && ACCOUNT_QUESTIONS.has(view.question) ? (
        <p data-testid="connect-accounts-more" className={HINT}>
          {connectText(language, "accounts_more", { n: view.options.length, total: view.total })}
        </p>
      ) : null}
    </div>
  );
}

/** Multi-select: search, a checklist with the selection pinned, and the commit in the footer. */
function MultiChoice({
  host,
  view,
  shown,
  compact,
}: {
  host: ConnectHost;
  view: ChoiceView;
  shown: ConnectState;
  compact: boolean;
}) {
  const language = view.language;
  const id = useId();
  const questionId = `${id}-question`;
  const searchId = `${id}-search`;
  const listId = `${id}-list`;
  const hintId = `${id}-hint`;
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<readonly ConnectOption[]>(() =>
    view.selectedIds.flatMap((sid) => view.options.filter((o) => o.id === sid)),
  );
  const q = useDebounced(query.trim(), CONNECT_OPTIONS_DEBOUNCE_MS);
  const found = useConnectOptions(view.requestId, q, { enabled: view.searchable !== null });
  const choose = useConnectChoose(host);
  const busy = shown === "pending" || choose.isPending || choose.isSuccess;
  const { line, canRetry } = errorLineOf(view, shown, choose.error, busy);

  const searching = q !== "" && found.data !== undefined;
  const results = searching ? found.data.options : view.options;
  const total = searching ? found.data.total : view.total;
  const rows = checklistRows(picked, results);
  const noMatch = searching && results.length === 0;
  const more = total > results.length;
  const pickedIds = new Set(picked.map((o) => o.id));
  const count = picked.length;
  const signIn = view.commit === "sign_in";

  const toggle = (option: ConnectOption) =>
    setPicked(pickedIds.has(option.id) ? picked.filter((o) => o.id !== option.id) : [...picked, option]);
  const commit = () => {
    if (count === 0) return;
    choose.mutate({
      requestId: view.requestId,
      actionHash: view.actionHash,
      optionIds: picked.map((o) => o.id),
    });
  };
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Escape") return;
    // Escape clears the query; it never dismisses the card (a second Escape does nothing).
    e.stopPropagation();
    if (query !== "") {
      e.preventDefault();
      setQuery("");
    }
  };

  // "for Soporte" with one selection, "for 2 teams" / "for 2 people" with several (UI-SPEC copy table).
  const commitLabel = signIn
    ? copyNodes(language, "sign_in_cta_for", {
        // 07.41-23 follow-up: the sign-in line names the provider once, as the sign-in card does.
        service: view.signInService ?? view.service,
        audience:
          count === 1
            ? (picked[0]?.label ?? "")
            : connectText(language, view.searchable === "people" ? "cta_n_people" : "cta_n_teams", {
                n: count,
              }),
      })
    : copyNodes(language, "continue_with", { n: count });
  const status = noMatch
    ? connectText(language, view.searchable === "people" ? "no_person_matches" : "no_team_matches", {
        query: q,
      })
    : more
      ? connectText(language, "showing_of", { n: results.length, total })
      : "";

  return (
    <div className="min-w-0" aria-busy={busy || undefined}>
      <div className={bodyOf(compact)}>
        <p id={questionId} tabIndex={-1} className={cn(BODY, "outline-none")}>
          {questionNodes(language, view)}
        </p>
        {line}
        {canRetry && view.searchable ? (
          <div className="min-w-0">
            <Label htmlFor={searchId} className="sr-only">
              {connectText(language, view.searchable === "people" ? "search_people" : "search_teams")}
            </Label>
            <Input
              id={searchId}
              type="search"
              data-testid="connect-search"
              placeholder={connectText(
                language,
                view.searchable === "people" ? "search_people" : "search_teams",
              )}
              aria-controls={listId}
              autoComplete="off"
              spellCheck={false}
              value={query}
              disabled={busy}
              maxLength={80}
              onChange={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={onSearchKey}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest" })}
              className="max-lg:h-11"
            />
          </div>
        ) : null}
        {canRetry ? (
          <div id={listId} role="group" aria-labelledby={questionId} className="grid min-w-0 gap-0.5">
            {rows.map((option) => {
              const on = pickedIds.has(option.id);
              return (
                <Button
                  key={option.id}
                  type="button"
                  variant="ghost"
                  data-testid={`connect-row-${option.id}`}
                  aria-pressed={on}
                  aria-label={option.detail ? `${option.label}, ${option.detail}` : option.label}
                  disabled={busy}
                  onClick={() => toggle(option)}
                  className="h-auto min-h-10 w-full justify-start gap-2 whitespace-normal px-2 py-1.5 text-left font-normal max-lg:min-h-11"
                >
                  <span
                    aria-hidden
                    className={cn(
                      "inline-flex size-4 shrink-0 items-center justify-center rounded-sm border",
                      on ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background",
                    )}
                  >
                    {on ? <Check className="size-3" /> : null}
                  </span>
                  <span className="min-w-0 flex-1 break-words font-medium text-[13px] leading-5">
                    {untrustedNodes(option.label)}
                  </span>
                  {option.detail ? (
                    <span className="min-w-0 shrink wrap-anywhere text-muted-foreground text-xs leading-4">
                      {untrustedNodes(option.detail)}
                    </span>
                  ) : null}
                </Button>
              );
            })}
          </div>
        ) : null}
        {canRetry && noMatch ? (
          <p className={cn(HINT, "flex flex-wrap items-center gap-x-2")}>
            <span>{status}</span>
            <Button
              type="button"
              variant="link"
              size="sm"
              data-testid="connect-clear-search"
              onClick={() => setQuery("")}
              className="h-auto text-xs max-lg:min-h-11"
            >
              {connectText(language, "clear_search")}
            </Button>
          </p>
        ) : null}
        {canRetry && more && !noMatch ? <p className={cn(HINT, "tabular-nums")}>{status}</p> : null}
        <p className="sr-only" aria-live="polite">
          {status}
        </p>
      </div>
      {canRetry ? (
        <div className={footerOf(compact)}>
          <div className={FOOTER_ROW}>
            {count === 0 ? (
              <p id={hintId} className={cn(HINT, "max-sm:text-center")}>
                {connectText(language, "pick_hint")}
              </p>
            ) : null}
            <Button
              type="button"
              variant={signIn ? "outline" : "default"}
              size={signIn ? "lg" : "default"}
              data-testid="connect-choice-commit"
              disabled={busy || count === 0}
              aria-describedby={count === 0 ? hintId : undefined}
              onClick={commit}
              className={cn(ACTION, "h-auto min-h-9 whitespace-normal", signIn && "min-h-10")}
            >
              {busy ? (
                <Spinner className="motion-reduce:animate-none" />
              ) : signIn ? (
                <Monogram service={view.service} />
              ) : null}
              <span className="min-w-0 break-words">
                {busy && signIn ? copyNodes(language, "opening", { service: view.service }) : commitLabel}
              </span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The choice widget: chips for a single choice, the searchable checklist for a multi-select. */
export function ConnectChoice({
  host,
  view,
  shown,
  compact = false,
}: {
  host: ConnectHost;
  view: ChoiceView;
  shown: ConnectState;
  compact?: boolean;
}) {
  return view.multi ? (
    <MultiChoice host={host} view={view} shown={shown} compact={compact} />
  ) : (
    <SingleChoice host={host} view={view} shown={shown} compact={compact} />
  );
}
