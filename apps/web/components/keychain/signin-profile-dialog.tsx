"use client";
import {
  CreateSignInProfile,
  ReplaceSignInProfile,
  ShareSignInProfile,
  type SignInProfile,
  signInCreateAction,
  signInRemoveAction,
  signInReplaceAction,
  signInShareAction,
} from "@ocw/contracts";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { dateTimeText } from "@/lib/clock";
import { useMe, useMembers } from "@/lib/queries";
import { type ProfileOperation, submitProfile } from "@/lib/signin-profiles";
import { type PrivateChange, PrivateConfirmation } from "./private-confirmation";

type Owned = Exclude<SignInProfile, { access: "recipient" }>;
export type ProfileDialogMode =
  | { kind: "create" }
  | { kind: "share"; item: Extract<Owned, { access: "shared" }> }
  | { kind: "replace" | "remove"; item: Owned };
type Person = { userId: string; displayName: string };
const titles = {
  create: "Add sign-in",
  replace: "Replace sign-in",
  share: "Manage people",
  remove: "Remove sign-in",
};
const day = 86400000;
const dateField = (date: Date) =>
  new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
export function ProfileFields({
  mode,
  days,
  people,
  shared,
  factorAvailable = false,
  setShared,
}: {
  mode: ProfileDialogMode;
  days: number;
  people: Person[];
  shared: boolean;
  factorAvailable?: boolean;
  setShared: (value: boolean) => void;
}) {
  const prefix = useId();
  const creating = mode.kind === "create";
  const [deadline] = useState(() => dateField(new Date(Date.now() + days * day)));
  const selected = mode.kind === "share" ? mode.item.recipientIds : [];
  const replacingFactor = mode.kind === "replace" && mode.item.factorEnabled;
  const [factor, setFactor] = useState(false);
  const protectedFields = creating || mode.kind === "replace";
  return (
    <>
      {creating ? (
        <fieldset className="flex flex-wrap items-center gap-x-5">
          <legend className="font-medium">Who can use this sign-in?</legend>
          <label className="flex min-h-11 items-center gap-2">
            <input
              type="radio"
              checked={!shared}
              name="access"
              value="personal"
              onChange={() => setShared(false)}
            />{" "}
            Personal
          </label>
          <label className="flex min-h-11 items-center gap-2">
            <input
              type="radio"
              checked={shared}
              name="access"
              value="shared"
              onChange={() => setShared(true)}
            />{" "}
            Share with people
          </label>
        </fieldset>
      ) : (
        <p className="break-all rounded-md border bg-muted/30 p-3">
          <strong>{mode.item.alias}</strong>
          <br />
          {mode.item.origin}
          <br />
          Expires {dateTimeText(new Date(mode.item.expiresAt))}
        </p>
      )}
      {creating && shared ? (
        <p>
          Use separate credentials created for sharing. People can use this sign-in only during a private
          request. They cannot see its password.
        </p>
      ) : null}
      {creating ? (
        <div className="grid gap-3">
          <label htmlFor={`${prefix}-label`} className="grid gap-1.5">
            Label
            <Input id={`${prefix}-label`} name="alias" required autoComplete="off" maxLength={80} />
          </label>
          <label htmlFor={`${prefix}-origin`} className="grid gap-1.5">
            Exact HTTPS origin
            <Input
              id={`${prefix}-origin`}
              name="origin"
              required
              autoCapitalize="none"
              autoComplete="off"
              type="url"
              inputMode="url"
              placeholder="https://accounts.example"
              spellCheck={false}
              maxLength={320}
            />
          </label>
        </div>
      ) : null}
      {mode.kind === "share" || (creating && shared) ? (
        <fieldset className="grid gap-1">
          <legend className="font-medium">People with use-only access</legend>
          <div className="max-h-44 overflow-y-auto rounded-lg border px-3 py-1">
            {!people.length ? (
              <p className="py-3 text-muted-foreground">No other active members available.</p>
            ) : null}
            {people.map((p) => (
              <label key={p.userId} className="flex min-h-11 items-center gap-3 break-words">
                <input
                  type="checkbox"
                  name="recipientIds"
                  value={p.userId}
                  defaultChecked={selected.includes(p.userId)}
                />
                {p.displayName}
              </label>
            ))}
          </div>
          {mode.kind === "share" ? (
            <p className="text-muted-foreground text-xs">Clear every selection to remove shared access.</p>
          ) : null}
        </fieldset>
      ) : null}
      {protectedFields ? (
        <div className="grid gap-3">
          <label htmlFor={`${prefix}-expires`} className="grid min-w-0 gap-1.5">
            {creating ? "Expiration" : "Renew until (optional)"}
            <Input
              type="datetime-local"
              id={`${prefix}-expires`}
              name="expiresAt"
              max={deadline}
              required={creating}
              defaultValue={creating ? deadline : ""}
            />
            <span className="text-muted-foreground text-xs">
              Your organization allows up to {days} {days === 1 ? "day" : "days"}.{" "}
              {creating ? "" : "Leave blank to keep the current deadline."}
            </span>
          </label>
          <label htmlFor={`${prefix}-user`} className="grid gap-1.5">
            Username
            <Input
              id={`${prefix}-user`}
              name="username"
              required
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={512}
            />
          </label>
          <label htmlFor={`${prefix}-secret`} className="grid gap-1.5">
            Password for this site
            <Input
              type="password"
              id={`${prefix}-secret`}
              name="password"
              autoComplete="new-password"
              required
              maxLength={4096}
            />
          </label>
          {factorAvailable || replacingFactor ? (
            <fieldset className="grid min-w-0 gap-1 rounded-md border p-3">
              <legend className="px-1 font-medium">Optional two-factor verification</legend>
              {factorAvailable ? (
                <label className="flex min-h-11 items-center gap-2">
                  <input type="radio" name="factorChoice" value="enable" onChange={() => setFactor(true)} />
                  {replacingFactor ? "Replace" : "Enable"} the local test authenticator
                </label>
              ) : null}
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="radio"
                  name="factorChoice"
                  value={replacingFactor ? "remove" : "none"}
                  defaultChecked={!replacingFactor}
                  required={replacingFactor}
                  onChange={() => setFactor(false)}
                />
                {replacingFactor ? "Remove two-factor verification" : "Leave off"}
              </label>
              {factorAvailable ? (
                <label htmlFor={`${prefix}-factor`} className="grid gap-1.5">
                  Test enrollment for signin.ocw.test
                  <Input
                    type="password"
                    id={`${prefix}-factor`}
                    name="factorEnrollment"
                    required={factor}
                    disabled={!factor}
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={40}
                  />
                  <span className="text-xs text-muted-foreground">
                    Use only the enrollment issued for the local test account. Each use requires a separate
                    confirmation.
                  </span>
                </label>
              ) : null}
            </fieldset>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export async function reviewProfile(mode: ProfileDialogMode, data: FormData, shared: boolean, days: number) {
  const field = (name: string) => String(data.get(name) ?? "");
  const recipientIds = data.getAll("recipientIds").map(String);
  const prepare = async (op: ProfileOperation, summary: string): Promise<PrivateChange> => {
    const action = await (op.kind === "create"
      ? signInCreateAction(op.input)
      : op.kind === "replace"
        ? signInReplaceAction(op.id, op.input)
        : op.kind === "share"
          ? signInShareAction(op.id, op.input)
          : signInRemoveAction(op.id, op.input.expectedRevision));
    return {
      action,
      summary,
      apply: async (proof: string, signal: AbortSignal) => {
        await submitProfile(op, proof, signal);
      },
    };
  };
  if (mode.kind === "remove") {
    return prepare(
      { kind: "remove", id: mode.item.id, input: { expectedRevision: mode.item.revision } },
      `Remove ${mode.item.alias} for ${mode.item.origin}? This ends all sessions created with it.${mode.item.access === "shared" ? ` ${mode.item.recipientIds.length} people will lose access.` : ""}`,
    );
  }
  if (mode.kind === "share") {
    const input = ShareSignInProfile.safeParse({ expectedRevision: mode.item.revision, recipientIds });
    if (!input.success) throw new Error("Choose up to 100 people.");
    return prepare(
      { kind: "share", id: mode.item.id, input: input.data },
      `Update access to ${mode.item.origin} from ${mode.item.recipientIds.length} to ${recipientIds.length} people and end all existing sessions?`,
    );
  }
  const raw = field("expiresAt");
  const date = Date.parse(raw);
  if (
    (mode.kind === "create" || raw) &&
    (!Number.isFinite(date) || date <= Date.now() || date > Date.now() + days * day)
  )
    throw new Error("Choose a future expiration within your organization’s limit.");
  const expiresAt = raw ? new Date(date).toISOString() : undefined;
  const choice = field("factorChoice");
  const replaceFactor = mode.kind === "replace" && mode.item.factorEnabled;
  if (replaceFactor && !["enable", "remove"].includes(choice))
    throw new Error("Replace or remove the two-factor setting.");
  const enrollment = field("factorEnrollment");
  if (
    choice === "enable" &&
    (!/^[0-9a-f]{40}$/.test(enrollment) ||
      (mode.kind === "create" ? field("origin") : mode.item.origin) !== "https://signin.ocw.test")
  )
    throw new Error("Check the test enrollment and the exact origin.");
  const credentials = {
    username: field("username"),
    password: field("password"),
    ...(choice === "enable" ? { factor: { kind: "fixture_totp" as const, enrollment } } : {}),
  };
  const factorSummary =
    choice === "enable"
      ? " Enable two-factor verification."
      : choice === "remove"
        ? " Remove two-factor verification."
        : "";
  if (mode.kind === "replace") {
    const input = ReplaceSignInProfile.safeParse({
      expectedRevision: mode.item.revision,
      ...(choice === "remove" ? { removeFactor: true } : {}),
      ...credentials,
      ...(expiresAt ? { expiresAt } : {}),
    });
    if (!input.success) throw new Error("Enter a new username and password.");
    return prepare(
      { kind: "replace", id: mode.item.id, input: input.data },
      `Replace the sign-in for ${mode.item.origin} and end its active sessions? Access expires ${dateTimeText(new Date(expiresAt ?? mode.item.expiresAt))}.${factorSummary}`,
    );
  }
  if (shared && !recipientIds.length) throw new Error("Select the people who can use this sign-in.");
  const parsed = CreateSignInProfile.safeParse({
    alias: field("alias"),
    origin: field("origin"),
    expiresAt,
    ...credentials,
    ...(shared ? { kind: "shared", recipientIds } : { kind: "personal" }),
  });
  if (!parsed.success)
    throw new Error(
      "Check the label, credentials and exact HTTPS origin. Leave out paths and query strings.",
    );
  return prepare(
    { kind: "create", input: parsed.data },
    `Save ${parsed.data.origin} ${shared ? `for ${recipientIds.length} selected people` : "for your use only"} until ${dateTimeText(new Date(parsed.data.expiresAt))}?${factorSummary}`,
  );
}

export function SignInProfileDialog({
  mode,
  factorAvailable = false,
  days,
  onClose,
  refresh,
}: {
  mode: ProfileDialogMode;
  days: number;
  factorAvailable?: boolean;
  onClose: () => void;
  refresh: () => Promise<unknown>;
}) {
  const [shared, setShared] = useState(false),
    [change, setChange] = useState<PrivateChange | null>(null);
  const [error, setError] = useState("");
  const member = useMe({ enabled: false }).data?.user.id;
  const people = (useMembers().data?.members ?? []).filter(
    (m) => m.userId !== member && m.status === "active",
  );
  const form = useRef<HTMLFormElement>(null);
  const active = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    active.current = true;
    const clear = () => {
      active.current = false;
      form.current?.reset();
    };
    const cancel = () => {
      clear();
      close.current();
    };
    const hidden = () => {
      if (document.hidden) cancel();
    };
    window.addEventListener("pagehide", cancel);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      clear();
      window.removeEventListener("pagehide", cancel);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, []);
  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = event.currentTarget;
    try {
      const next = await reviewProfile(mode, new FormData(target), shared, days);
      target.reset();
      if (!active.current) return;
      setChange({
        ...next,
        onError: () => {
          void refresh();
          toast.error("Sign-in not changed. Review the latest version and try again.");
        },
        apply: async (proof: string, signal: AbortSignal) => {
          await next.apply(proof, signal);
          await refresh();
          toast.success(mode.kind === "remove" ? "Sign-in removed." : "Sign-in saved.");
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Check the sign-in details.");
    }
  }
  if (change) return <PrivateConfirmation change={change} onClose={onClose} />;
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{titles[mode.kind]}</DialogTitle>
          <DialogDescription>
            {mode.kind === "create"
              ? "A saved sign-in requires your private approval each time. Unsupported sites use manual control."
              : "Existing sessions created with this sign-in will end."}
          </DialogDescription>
        </DialogHeader>
        <form ref={form} onSubmit={review} autoComplete="off" className="grid min-w-0 gap-4 text-sm">
          <ProfileFields {...{ mode, days, people, shared, setShared, factorAvailable }} />
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant={mode.kind === "remove" ? "destructive" : "default"}>
              {mode.kind === "remove" ? "Review removal" : "Review sign-in"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
