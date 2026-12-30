"use client";

import type { AppServiceView } from "@ocw/contracts";
import { Eye, Send } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { WhatIsSent } from "@/components/approvals/fields-view";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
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
import { FormField } from "@/components/ui/form-field";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import type { ServiceCall } from "@/lib/app-bridge";
import { useAllowService, useAppServices, useStopService } from "@/lib/app-queries";

/**
 * ADR-0186: an app uses a connected service only with an account the person picked here, for the tools they saw here,
 * and each call that changes something only after they saw it. The app cannot open, fill in or answer any of this.
 */

const CONNECTIONS = "/settings/connections";
const inWords = (names: string[]) =>
  names.length > 3
    ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
    : names.join(", ").replace(/, ([^,]*)$/, " and $1");
const whose = (kind: string) =>
  kind === "own" ? "yours" : kind === "company" ? "your company's" : "shared with you";

function Loading() {
  return (
    <div role="status" aria-label="Loading" className="grid gap-3">
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-16 w-full" />
    </div>
  );
}

/** What the app does with a service, reading first. */
function Tools({ tools }: { tools: AppServiceView["tools"] }) {
  return [false, true].map((changes) => {
    const some = tools.filter((t) => t.changes === changes);
    if (!some.length) return null;
    const Icon = changes ? Send : Eye;
    return (
      <div key={String(changes)} className="grid gap-1.5">
        <p className="flex items-center gap-2 font-medium text-sm">
          <Icon aria-hidden className="size-4 text-muted-foreground" />
          {changes ? "Asks you each time" : "Reads without asking again"}
        </p>
        <ul className="grid gap-1 pl-6 text-muted-foreground text-sm">
          {some.map((t) => (
            <li key={t.name} className="[overflow-wrap:anywhere]">
              {untrustedNodes(t.title)}
            </li>
          ))}
        </ul>
      </div>
    );
  });
}

export function AllowServiceDialog({
  appId,
  title,
  service: key,
  shared,
  done,
}: {
  appId: string;
  title: string;
  service: string;
  shared: boolean;
  done: (yes?: boolean) => void;
}) {
  const services = useAppServices(appId);
  const allow = useAllowService(appId);
  const [picked, setPicked] = useState("");
  const service = services.data?.services.find((s) => s.key === key);
  const accounts = service?.accounts.filter((a) => a.usable) ?? [];
  const account = accounts.find((a) => a.id === picked) ?? accounts[0];
  const name = service?.name ?? "this service";
  const none = service && (service.tools.length === 0 || accounts.length === 0);
  const submit = () => {
    if (!services.data || !service || !account) return;
    allow
      .mutateAsync({
        key,
        versionId: services.data.versionId,
        accountId: account.id,
        tools: service.tools.map((t) => t.name),
      })
      .then(
        () => done(true),
        // What it asks for changed: the person sees it as it is now.
        () => void services.refetch(),
      );
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !allow.isPending && done()}>
      <DialogContent data-testid="app-service-allow">
        <DialogHeader>
          <DialogTitle className="break-words">
            {none && service.tools.length ? `Connect ${name} first` : `Let “${title}” use ${name}?`}
          </DialogTitle>
          <DialogDescription>
            {none
              ? service.tools.length
                ? `“${title}” shows things from ${name} with your own account, and you have none connected.`
                : `You cannot use ${name} here. An administrator of your company can change that.`
              : `${service?.asksAgain ? "The app changed since you allowed it. " : ""}It uses your account and sees what you can see there. It never gets your password.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="grid content-start gap-4">
          {services.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {errorMessage(services.error)}
            </p>
          ) : !service ? (
            services.isPending ? (
              <Loading />
            ) : (
              <p className="text-sm">This app does not use this service any more.</p>
            )
          ) : none ? null : (
            <>
              {accounts.length > 1 ? (
                <FormField id="app-service-account" label="Account">
                  <Select
                    value={account?.id ?? ""}
                    items={Object.fromEntries(accounts.map((a) => [a.id, a.label]))}
                    onValueChange={(v) => v && setPicked(v)}
                  >
                    <SelectTrigger id="app-service-account" className="max-md:h-11" />
                    <SelectContent>
                      {accounts.map((a) => (
                        <SelectItem key={a.id} value={a.id} className="max-md:min-h-11">
                          {a.label} · {whose(a.kind)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </FormField>
              ) : account ? (
                <p className="rounded-lg border px-3 py-2.5 text-sm [overflow-wrap:anywhere]">
                  {account.label} <span className="text-muted-foreground">· {whose(account.kind)}</span>
                </p>
              ) : null}
              <Tools tools={service.tools} />
              {services.data?.writtenBy.length ? (
                <p className="text-muted-foreground text-sm [overflow-wrap:anywhere]">
                  Made by {inWords(services.data.writtenBy)}. Tandem asks you again if somebody else changes
                  it.
                </p>
              ) : null}
              {shared ? (
                <p className="text-muted-foreground text-sm">
                  Other people use this app too. What it reads with your account can end up where they see it.
                </p>
              ) : null}
            </>
          )}
          {allow.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {errorMessage(allow.error)}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" disabled={allow.isPending} onClick={() => done()}>
            Not now
          </Button>
          {none ? (
            service.tools.length ? (
              <Link href={CONNECTIONS} className={buttonVariants({ className: "min-h-11" })}>
                Connect {name}
              </Link>
            ) : null
          ) : (
            <Button className="min-h-11" disabled={!account || allow.isPending} onClick={submit}>
              {allow.isPending ? <Spinner /> : null}
              Allow
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmCallDialog({
  title,
  call,
  done,
}: {
  title: string;
  call: ServiceCall;
  done: (yes?: boolean) => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && done()}>
      <DialogContent data-testid="app-service-confirm">
        <DialogHeader>
          <DialogTitle className="break-words">Send this to {call.service}?</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            “{title}” asks for “{untrustedNodes(call.action)}” with your account {call.account}.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <WhatIsSent fields={call.fields} cut={call.cut} notices={call.notices} json={call.json} />
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" onClick={() => done()}>
            Cancel
          </Button>
          <Button className="min-h-11" onClick={() => done(true)}>
            <Send /> Send
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What the person allowed this app to use, and where they take it back. */
export function AppServicesDialog({
  app,
  close,
}: {
  app: { id: string; name: string; reach: string };
  close: () => void;
}) {
  const services = useAppServices(app.id);
  const stop = useStopService(app.id);
  const [allowing, setAllowing] = useState<string | null>(null);
  const failed = services.error ?? stop.error;
  if (allowing)
    return (
      <AllowServiceDialog
        appId={app.id}
        title={app.name}
        service={allowing}
        shared={app.reach !== "private"}
        done={() => setAllowing(null)}
      />
    );
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent data-testid="app-services-dialog">
        <DialogHeader>
          <DialogTitle>Connected services</DialogTitle>
          <DialogDescription className="break-words">
            What “{app.name}” can use for you. Everyone uses their own accounts.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="grid content-start gap-3">
          {services.isPending ? <Loading /> : null}
          {services.data?.services.map((s) => (
            <div key={s.key} className="flex min-w-0 items-center gap-3 rounded-lg border px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">{s.name}</p>
                <p className="truncate text-muted-foreground text-sm">
                  {s.allowed ? s.allowed.label : s.tools.length ? "Not allowed" : "Not available to you"}
                </p>
                {s.asksAgain ? <p className="text-sm">The app changed. Allow it again.</p> : null}
              </div>
              {s.allowed ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="max-md:h-11"
                  aria-label={`Stop using ${s.name}`}
                  disabled={stop.isPending}
                  onClick={() => stop.mutate(s.key)}
                >
                  Stop
                </Button>
              ) : null}
              {s.tools.length && (!s.allowed || s.asksAgain) ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="max-md:h-11"
                  aria-label={`Allow ${s.name}`}
                  onClick={() => setAllowing(s.key)}
                >
                  Allow…
                </Button>
              ) : null}
            </div>
          ))}
          {failed ? (
            <p role="alert" className="text-destructive text-sm">
              {errorMessage(failed)}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" onClick={close}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
