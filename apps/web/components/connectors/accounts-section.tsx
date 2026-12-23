"use client";
import {
  CONNECTOR_ACCOUNTS_MAX,
  type ConnectorAccount,
  ConnectorAccountCreateAnswer,
  ConnectorAccountLabel,
  ConnectorAccountRemoved,
  ConnectorAccountResult,
  type ConnectorLoopback,
  type ConnectorSheet,
} from "@ocw/contracts";
import { ExternalLink, MoreHorizontal, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { api, isApiError } from "@/lib/api";
import { getRuntimeConfig } from "@/lib/config";
import { connectorErrorSentence } from "@/lib/connections-format";
import { useInstalledConnectorSignIn } from "@/lib/connector-installed-signin";
import { connectorUrl, useRefreshSheet } from "@/lib/connector-sheet-queries";
import { useDesktop } from "@/lib/desktop";

export function nextDefault<T extends { id: string; createdAt: string }>(
  rows: readonly T[],
  removed: string,
) {
  return rows
    .filter((a) => a.id !== removed)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
}

/**
 * The add / reconnect body: a new account's name, a key, and for an installed sign-in main's loopback (ADR-0116).
 */
export function accountRequestBody(o: {
  add: boolean;
  label: string;
  secret?: string;
  loopback?: ConnectorLoopback;
}) {
  return {
    ...(o.add ? { label: o.label } : {}),
    ...(o.secret !== undefined ? { secret: o.secret } : {}),
    ...(o.loopback ? { loopback: o.loopback } : {}),
  };
}

type Action = { kind: "add" } | { kind: "rename" | "remove" | "reconnect"; account: ConnectorAccount };
function AccountDialog({
  sheet,
  action,
  close,
}: {
  sheet: ConnectorSheet;
  action: Action;
  close: () => void;
}) {
  const { server, accounts } = sheet;
  const nameId = useId();
  const keyId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const account = action.kind === "add" ? null : action.account;
  const [label, setLabel] = useState(account?.label ?? "");
  const [secret, setSecret] = useState("");
  const needsName = action.kind === "add" || action.kind === "rename";
  const needsKey =
    server.mode === "per_member_secret" && (action.kind === "add" || action.kind === "reconnect");
  const refresh = useRefreshSheet();
  // ADR-0116: in the installed app the provider's page opens in the system browser and this dialog waits for it.
  const signIn = useInstalledConnectorSignIn((end) => {
    if (end.kind === "connected") {
      toast.success("Connected «" + label.trim() + "».");
      void refresh().then(close);
    } else setError(connectorErrorSentence(end.code, server.name).text);
  });
  const waiting = signIn.state.kind === "waiting";
  const next = account?.isDefault ? nextDefault(accounts, account.id) : null;
  const remove = action.kind === "remove";
  const button = remove ? "Remove" : action.kind === "rename" ? "Rename" : needsKey ? "Connect" : "Continue";
  const title = remove
    ? "Remove “" + label + "”?"
    : action.kind === "rename"
      ? "Rename “" + account?.label + "”"
      : action.kind === "reconnect"
        ? "Reconnect “" + label + "”"
        : accounts.length
          ? "Add another " + server.name + " account"
          : "Connect " + server.name;
  async function save(e: FormEvent) {
    e.preventDefault();
    if (pending || waiting) return;
    const value = label.trim();
    if (needsName && !ConnectorAccountLabel.safeParse(value).success) {
      setError(
        !value ? "Give the account a name." : "Use 1 to 60 characters and a name other than “default”.",
      );
      return;
    }
    if (needsKey && !secret.trim()) {
      setError("Enter your key.");
      return;
    }
    setPending(true);
    setError("");
    const url = connectorUrl(server.id) + "/accounts" + (account ? "/" + account.id : "");
    try {
      if (remove) {
        await api.del(url, { schema: ConnectorAccountRemoved });
        toast.success("Removed «" + label + "».");
      } else if (action.kind === "rename") {
        await api.patch(url, { body: { label: value }, schema: ConnectorAccountResult });
        toast.success("Renamed to «" + value + "».");
      } else {
        const post = (loopback?: ConnectorLoopback) =>
          api.post(url + (account ? "/reconnect" : ""), {
            body: accountRequestBody({
              add: !account,
              label: value,
              ...(needsKey ? { secret } : {}),
              ...(loopback ? { loopback } : {}),
            }),
            schema: ConnectorAccountCreateAnswer,
          });
        if (!needsKey) {
          // A sign-in: in the installed app the system browser signs in and this dialog waits for main's loopback.
          await signIn.start(async (loopback) => {
            const started = await post(loopback);
            if (!("authorizeUrl" in started)) throw new Error("Expected a sign-in");
            return started;
          });
          return;
        }
        const result = await post();
        if ("authorizeUrl" in result) {
          window.location.assign(result.authorizeUrl);
          return;
        }
        toast.success("Connected «" + result.account.label + "».");
      }
      await refresh();
      close();
    } catch (err) {
      const code = isApiError(err) ? err.code : "";
      setError(
        code === "account_label_taken"
          ? "You already have an account named “" + value + "”."
          : code === "connector_account_cap"
            ? "You can connect up to 5 " + server.name + " accounts."
            : code === "invalid_key"
              ? "Check your key and try again."
              : "Couldn't change this account. Try again.",
      );
    } finally {
      setSecret("");
      setPending(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !pending) close();
      }}
    >
      <DialogContent className="sm:max-w-md" data-testid={"account-" + action.kind + "-dialog"}>
        <form className="grid min-w-0 gap-4" onSubmit={save}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {remove
                ? "Your agents can't use this account any more, and requests waiting for approval with it won't run." +
                  (next ? " «" + next.label + "» becomes your default." : "")
                : needsName
                  ? "Give it a name so you and your agents can tell your accounts apart."
                  : needsKey
                    ? "Enter a replacement key. Your old key stays hidden."
                    : "Continue to " + server.name + " to sign in again."}
            </DialogDescription>
          </DialogHeader>
          {needsName || needsKey || error || waiting ? (
            <DialogBody className="grid gap-3">
              {waiting ? (
                <p
                  role="status"
                  className="flex items-center gap-2 text-muted-foreground text-sm"
                  data-testid="account-waiting"
                >
                  <Spinner /> Waiting for your browser…
                </p>
              ) : null}
              {needsName ? (
                <label htmlFor={nameId} className="grid gap-1.5 font-medium text-sm">
                  Name
                  <Input
                    id={nameId}
                    className="max-lg:h-11 max-lg:text-base"
                    maxLength={60}
                    value={label}
                    disabled={waiting}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder={server.name + " personal"}
                    autoComplete="off"
                  />
                </label>
              ) : null}
              {needsKey ? (
                <label htmlFor={keyId} className="grid gap-1.5 font-medium text-sm">
                  Key
                  <Input
                    id={keyId}
                    type="password"
                    className="max-lg:h-11 max-lg:text-base"
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    autoComplete="new-password"
                  />
                </label>
              ) : null}
              {error ? (
                <p className="text-destructive text-sm" role="alert">
                  {error}
                </p>
              ) : null}
            </DialogBody>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              className="max-lg:h-11"
              variant="outline"
              disabled={pending}
              onClick={waiting ? signIn.cancel : close}
              data-testid="account-dialog-cancel"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="max-lg:h-11"
              variant={remove ? "destructive" : "default"}
              disabled={pending || waiting}
            >
              {pending ? "Working…" : button}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AccountsSection({ sheet }: { sheet: ConnectorSheet }) {
  const { server, accounts, usable } = sheet;
  const [action, setAction] = useState<Action | null>(null);
  const [saving, setSaving] = useState(false);
  const refresh = useRefreshSheet();
  // The installed workspace signs in from the dialog (ADR-0116); only a plain desktop window hands off to the browser.
  const desktop =
    useDesktop() !== null && !getRuntimeConfig().workspace && server.mode === "per_member_oauth";
  const atCap = accounts.length >= CONNECTOR_ACCOUNTS_MAX;
  const desktopHref = "/connectors/" + server.id + "#accounts";
  async function choose(account: ConnectorAccount) {
    setSaving(true);
    try {
      await api.patch(connectorUrl(server.id) + "/accounts/" + account.id, {
        body: { isDefault: true },
        schema: ConnectorAccountResult,
      });
      await refresh();
      toast.success("«" + account.label + "» is now your default " + server.name + " account.");
    } catch {
      toast.error("Couldn't change the default account. Try again.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section
      id="accounts"
      aria-labelledby="accounts-title"
      className="grid scroll-mt-4 gap-3"
      data-testid="connector-accounts"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="accounts-title" tabIndex={-1} className="font-semibold text-[15px]">
          Accounts
        </h2>
        <span className="text-muted-foreground text-xs">{accounts.length} of 5</span>
      </div>
      {accounts.length ? (
        <ul className="divide-y rounded-xl border bg-card">
          {accounts.map((a) => (
            <li
              key={a.id}
              tabIndex={-1}
              className="flex min-h-16 items-center gap-3 px-4 py-3"
              data-testid="account-row"
              data-account-id={a.id}
              data-default={a.isDefault}
              data-status={a.status}
            >
              <span
                aria-hidden
                className="grid size-9 shrink-0 place-items-center rounded-lg border bg-muted/40 font-medium"
              >
                {[...a.label][0]?.toLocaleUpperCase()}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-medium text-sm">{a.label}</span>
                  {a.isDefault ? (
                    <Badge variant="outline" data-testid="account-default">
                      Default
                    </Badge>
                  ) : null}
                  {a.status === "needs_reconnect" ? (
                    <Badge variant="warning">Needs reconnecting</Badge>
                  ) : null}
                </div>
                <p className="mt-0.5 break-words text-muted-foreground text-xs">
                  {a.accountLabel ? "Connected as " + a.accountLabel + " · since " : "Since "}
                  {new Date(a.createdAt).toLocaleDateString()}
                </p>
              </div>
              {usable && !server.api && a.status === "needs_reconnect" && !desktop ? (
                <Button
                  className="max-sm:hidden"
                  size="sm"
                  data-testid="connector-reconnect"
                  onClick={() => setAction({ kind: "reconnect", account: a })}
                >
                  <RefreshCw />
                  Reconnect
                </Button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      aria-label={"Actions for " + a.label}
                      variant="ghost"
                      size="icon-sm"
                      className="max-lg:size-11"
                      disabled={saving}
                      data-testid="account-menu"
                    />
                  }
                >
                  <MoreHorizontal />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {usable ? (
                    <>
                      <DropdownMenuItem onClick={() => setAction({ kind: "rename", account: a })}>
                        <Pencil />
                        Rename
                      </DropdownMenuItem>
                      {!a.isDefault ? (
                        <DropdownMenuItem onClick={() => void choose(a)}>Make default</DropdownMenuItem>
                      ) : null}
                      {server.api ? null : desktop ? (
                        <DropdownMenuItem render={<a href={desktopHref} target="_blank" rel="noreferrer" />}>
                          Reconnect in browser
                        </DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem onClick={() => setAction({ kind: "reconnect", account: a })}>
                          <RefreshCw />
                          Reconnect
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => setAction({ kind: "remove", account: a })}
                  >
                    <Trash2 />
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-foreground">You haven't connected {server.name} yet.</p>
      )}
      {usable ? (
        <div className="grid gap-2">
          {server.api ? (
            <p className="text-muted-foreground text-xs">
              Ask your agent in chat to connect or reconnect {server.name}.
            </p>
          ) : desktop && !atCap ? (
            <a
              className={buttonVariants({ variant: "outline", className: "sm:w-fit" })}
              href={desktopHref}
              target="_blank"
              rel="noreferrer"
            >
              <ExternalLink />
              Connect in browser
            </a>
          ) : (
            <Button
              size="sm"
              className="w-full max-lg:h-11 sm:w-fit"
              variant={accounts.length ? "outline" : "default"}
              onClick={() => setAction({ kind: "add" })}
              data-testid="account-add"
              disabled={atCap}
              aria-describedby={atCap ? "account-cap" : undefined}
            >
              <Plus />
              {accounts.length ? "Add another account" : "Connect"}
            </Button>
          )}
          {!server.api && atCap ? (
            <p id="account-cap" className="text-muted-foreground text-xs">
              You can connect up to 5 {server.name} accounts.
            </p>
          ) : null}
          {accounts.length > 1 ? (
            <p className="text-muted-foreground text-xs">
              {server.accountChoice === "ask"
                ? "Your agents ask which account to use unless you name one."
                : "Your agents use your default account unless you name another."}
            </p>
          ) : null}
        </div>
      ) : null}
      {action ? <AccountDialog sheet={sheet} action={action} close={() => setAction(null)} /> : null}
    </section>
  );
}
