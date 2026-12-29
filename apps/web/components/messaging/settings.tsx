"use client";
import { type MessagingAccount, MessagingAccounts } from "@ocw/contracts";
import { ArrowLeft, ChevronRight, Info, MessageSquareLock, Plus, ShieldAlert } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import { AccountAccess } from "./account-access";
import { AccountCreator, AccountStatus, modes, providers, RetentionForm } from "./accounts";
import { Disconnect } from "./disconnect";
import { PersonalSwitch } from "./personal-switch";
import {
  actionClass,
  bodyClass,
  Failure,
  Loading,
  MessagingGate,
  note,
  root,
  rowClass,
  sectionClass,
  usePrivateQuery,
} from "./private";
import { PublicProfiles } from "./profile";
import { TelegramConnection } from "./telegram";
import { RiskText, WhatsAppPairing } from "./whatsapp";

function Prerequisites({ available }: { available: MessagingAccounts["available"] }) {
  return (
    <div className="grid gap-2 rounded-lg bg-muted/60 px-4 py-3 text-sm">
      <div className={rowClass}>
        <ShieldAlert aria-hidden size={16} />
        <strong>
          {!available.telegram && !available.whatsapp
            ? "Messaging is disabled on this server."
            : "Connection requirements"}
        </strong>
      </div>
      <p>
        WhatsApp Web requires an isolated worker, a phone and another screen.{" "}
        {!available.whatsapp && "The worker is unavailable."}
      </p>
      <RiskText />
      <p>
        Telegram requires a bot token and exclusive polling access.{" "}
        {!available.telegram && "Polling is disabled."}
      </p>
      <details>
        <summary className="min-h-11 cursor-pointer py-3 font-medium">Self-hosting guide</summary>
        <p>
          Ask the server operator to check the Messaging guide in docs/MESSAGING.md. Enable only the providers
          you use. WhatsApp Web stays unavailable until the worker and its prerequisites are approved.
          Telegram requires the server polling switch.
        </p>
      </details>
    </div>
  );
}
function AccountPanel({
  account,
  data,
  refresh,
}: {
  account: MessagingAccount;
  data: MessagingAccounts;
  refresh: () => void;
}) {
  const available = data.available[account.provider];
  const edit = { account, refresh };
  return (
    <>
      <div className="grid min-w-0 gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="min-w-0 break-words font-semibold text-base">{account.label}</h2>
          <div role="status">
            <AccountStatus account={account} />
          </div>
        </div>
        <p>
          {providers[account.provider]} {account.masked} · {modes[account.mode]}
        </p>
        <p className="text-muted-foreground text-xs">
          {account.verifiedAt
            ? `Last verified ${dateTimeText(new Date(account.verifiedAt))}`
            : "Identity not verified"}
        </p>
      </div>
      {!available && <Prerequisites available={data.available} />}
      {!account.operator ? (
        <p className={rowClass}>
          <Info size={16} aria-hidden />
          Only an account operator can change these settings.
        </p>
      ) : (
        <div key={account.id}>
          {account.retentionDays ? (
            <details className="border-t py-3">
              <summary className="min-h-11 cursor-pointer py-3 font-medium">
                Message retention · {account.retentionDays} {account.retentionDays === 1 ? "day" : "days"}
              </summary>
              <RetentionForm {...edit} key={account.retentionDays} />
            </details>
          ) : (
            <section className={sectionClass}>
              <RetentionForm {...edit} />
            </section>
          )}
          <section className={sectionClass}>
            <h3 className="font-semibold text-base">Connection</h3>
            {!account.retentionDays ? (
              <p className={note}>Save a retention period before connecting.</p>
            ) : !available ? (
              <p className={note}>This provider is unavailable.</p>
            ) : account.provider === "whatsapp" ? (
              <WhatsAppPairing {...edit} />
            ) : (
              <TelegramConnection {...edit} />
            )}
            <Disconnect {...edit} />
          </section>
          <details className="border-t py-3">
            <summary className="min-h-11 cursor-pointer py-3 font-semibold text-base">Account access</summary>
            <AccountAccess {...edit} members={data.members} />
          </details>
          <PublicProfiles {...edit} />
        </div>
      )}
    </>
  );
}
function Accounts({ organization }: { organization: string }) {
  const [selected, choose] = useState<string | null>(null);
  const [adding, add] = useState(false);
  const [last, setLast] = useState<string>();
  const first = useRef<HTMLHeadingElement>(null),
    back = useRef(false);
  const q = usePrivateQuery(`${root}/accounts`, MessagingAccounts, selected ? 4000 : 12000);
  const account = q.data?.accounts.find((a) => a.id === selected);
  const ready = !!account;
  useEffect(() => {
    if (ready || adding) first.current?.focus();
    else if (back.current) {
      const target = last && document.getElementById(`account-${last}`);
      (target || document.getElementById("add-account"))?.focus();
      back.current = false;
    }
  }, [ready, adding, last]);
  const select = (id: string) => {
    choose(id);
    setLast(id);
    add(false);
  };
  if (q.issue) return <Failure issue={q.issue} retry={q.reload} />;
  if (!q.data) return <Loading label="Loading accounts…" />;
  const { accounts, available } = q.data;
  return (
    <div className={bodyClass}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 ref={first} tabIndex={-1} className="min-w-0 break-words font-semibold text-base">
          {organization}
        </h2>
        {selected || adding ? (
          <Button
            className={actionClass}
            variant="ghost"
            onClick={() => {
              back.current = true;
              add(false);
              choose(null);
            }}
          >
            <ArrowLeft />
            Back to accounts
          </Button>
        ) : (
          <Button id="add-account" className={actionClass} onClick={() => add(true)}>
            <Plus />
            Add account
          </Button>
        )}
      </div>
      {adding ? (
        <AccountCreator
          onSaved={(id) => {
            q.reload();
            select(id);
          }}
        />
      ) : selected ? (
        account ? (
          <AccountPanel key={account.id} account={account} data={q.data} refresh={q.reload} />
        ) : (
          <Failure issue="missing" retry={q.reload} />
        )
      ) : (
        <>
          {accounts.length ? (
            <ul className="divide-y border-y">
              {accounts.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    id={`account-${a.id}`}
                    className="flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-4 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => select(a.id)}
                  >
                    <span className="grid min-w-0 flex-1 gap-1">
                      <span className="break-words font-medium">
                        {a.label} {a.masked}
                      </span>
                      <span className="text-muted-foreground text-xs">
                        {providers[a.provider]} · {modes[a.mode]}
                      </span>
                      <AccountStatus account={a} />
                    </span>
                    <ChevronRight className="size-4 shrink-0" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="grid justify-items-center gap-2 py-6 text-center">
              <MessageSquareLock className="size-6" aria-hidden />
              <h3 className="font-semibold text-base">No accounts connected</h3>
              <p className={note}>Add a WhatsApp Web number or a Telegram bot to receive private messages.</p>
            </div>
          )}
          <Prerequisites available={available} />
        </>
      )}
    </div>
  );
}
/**
 * Phase 34 (D-01, UI-SPEC § 7): the personal WhatsApp switch comes first, for `messaging.manage` viewers only (the gate
 * already requires it; this keeps the rule beside the section), above the unchanged accounts list.
 */
export function SettingsBody({ manage, accounts }: { manage: boolean; accounts: ReactNode }) {
  return (
    <>
      {manage ? <PersonalSwitch /> : null}
      {accounts}
    </>
  );
}
export function MessagingSettings() {
  return (
    <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid w-full max-w-[752px] gap-4 px-4 py-6">
        <MessagingGate area="settings">
          {(organization, access) => (
            <SettingsBody manage={access.manage} accounts={<Accounts organization={organization} />} />
          )}
        </MessagingGate>
      </div>
    </div>
  );
}
