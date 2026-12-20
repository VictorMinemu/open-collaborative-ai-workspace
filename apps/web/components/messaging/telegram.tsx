"use client";
import { MessagingAccount, TelegramConnect } from "@ocw/contracts";
import { AlertTriangle, KeyRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, isApiError } from "@/lib/api";
import type { EditorProps } from "./accounts";
import {
  accountPath,
  actionClass,
  bodyClass,
  Failure,
  fieldClass,
  note,
  rowClass,
  useAction,
} from "./private";

const advice = new Map<string, string>([
  ["webhook", "A webhook is active. Ask its operator to remove it before connecting this bot."],
  ["invalid_token", "Telegram refused this token. Get a replacement from BotFather."],
  ["poll_conflict", "Another poller is active. Stop it before reconnecting."],
  [
    "history_gap",
    "Updates may be missing. Check the account and verify the same bot again. Automation is paused.",
  ],
  ["rate_limit", "Telegram asked us to wait. Polling will resume after the backoff."],
  ["different_account", "This token belongs to a different bot or an account already in use."],
  ["unavailable", "Telegram is unavailable. Check the polling service."],
  ["invalid_identity", "The bot identity could not be verified."],
]);
export const telegramHelp = (reason: string) => advice.get(reason) ?? "Check the connection and try again.";
export function TelegramConnection({ account, refresh }: EditorProps) {
  const input = useRef<HTMLInputElement>(null),
    action = useAction();
  const [problem, setProblem] = useState<string>();
  const rotate = !!account.verifiedAt;
  useEffect(() => {
    const field = input.current;
    const clear = () => {
      if (field) field.value = "";
    };
    window.addEventListener("blur", clear);
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      clear();
      window.removeEventListener("blur", clear);
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", clear);
    };
  }, []);
  return (
    <form
      autoComplete="off"
      className={bodyClass}
      onSubmit={(e) => {
        e.preventDefault();
        const field = input.current;
        if (!field) return;
        const check = TelegramConnect.safeParse({
          token: field.value.trim(),
          expectedRevision: account.revision,
        });
        field.value = "";
        if (!check.success) {
          setProblem("Check the format of your bot token.");
          field.focus();
          return;
        }
        setProblem(undefined);
        void action.run(
          (signal) =>
            api.post(`${accountPath(account.id)}/telegram`, {
              body: check.data,
              schema: MessagingAccount,
              signal,
            }),
          () => refresh(),
          (e) => {
            if (isApiError(e) && advice.has(e.code)) setProblem(telegramHelp(e.code));
          },
        );
      }}
    >
      <p className={note}>
        {rotate
          ? "A replacement token must belong to the same verified bot."
          : "Create a bot with BotFather, then enter its token."}{" "}
        Use one poller and no webhook. The token is never shown again.
      </p>
      {account.reason && (
        <div
          role="status"
          className="flex min-w-0 items-start gap-3 rounded-lg border bg-muted/40 p-4 text-sm"
        >
          <AlertTriangle size={17} className="mt-0.5 shrink-0" aria-hidden />
          <div className="grid min-w-0 gap-1">
            <strong className="font-medium">
              {account.reason === "rate_limit" ? "Polling delayed" : "Bot connection paused"}
            </strong>
            <p>{telegramHelp(account.reason)}</p>
          </div>
        </div>
      )}
      {account.status === "connected" && (
        <p className={rowClass}>
          <KeyRound aria-hidden size={16} />
          Polling is active.
        </p>
      )}
      <label htmlFor="messaging-token" className={fieldClass}>
        Bot token
        <Input
          id="messaging-token"
          className="min-h-11"
          ref={input}
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={150}
          required
          disabled={action.busy}
          aria-invalid={!!problem}
        />
      </label>
      {problem ? (
        <p role="alert">{problem}</p>
      ) : action.issue ? (
        <Failure issue={action.issue} retry={refresh} />
      ) : null}
      <Button type="submit" className={actionClass} disabled={action.busy || account.status === "syncing"}>
        {rotate ? "Rotate token" : "Connect bot"}
      </Button>
    </form>
  );
}
