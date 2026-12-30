"use client";

import { type ConnectAskerView, type ConnectLanguage, type ConnectState, connectText } from "@ocw/contracts";
import { Eye, EyeOff } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { type ConnectHost, useConnectSecretSubmit } from "@/lib/connect-queries";
import { cn } from "@/lib/utils";
import { ApiConnectorConfirm, ApiConnectorPreview } from "./api-connector-preview";
import {
  ACTION,
  audienceLine,
  BODY,
  bodyOf,
  copyNodes,
  errorKey,
  FOOTER_ROW,
  footerOf,
  HINT,
  localErrorOf,
  SourceLine,
  UnreviewedLine,
} from "./connect-parts";

/**
 * W3, the sealed secret field (07.41 D-03, Pitfall 5; UI-SPEC W3): a service key pasted in the chat card goes straight
 * to the secret store. The field is uncontrolled: the key lives only in the DOM until submit, which reads it from the
 * ref, clears the field at once (before the answer, success or failure) and hands it to `useConnectSecretSubmit`, whose
 * mutation never keeps it. No React state holds the key (only whether the field is empty and whether it is shown), and
 * it never reaches the card, a toast, a log, the live region or an error line. No paste preview, no character count.
 * Outside a Base UI `Field.Root` (never one around a chat card) the vendored `Input` keeps no value state of its own.
 */

type SecretView = Extract<ConnectAskerView, { widget: "secret" }>;

export function ConnectSecret({
  host,
  view,
  shown,
  compact = false,
}: {
  host: ConnectHost;
  view: SecretView;
  shown: ConnectState;
  compact?: boolean;
}) {
  const language = view.language;
  const secret = useConnectSecretSubmit(host);
  const busy = shown === "pending" || secret.isPending || secret.isSuccess;
  const serverError = shown === "failed" && !busy ? (view.error ?? null) : null;
  const local = busy ? null : localErrorOf(secret.error);
  const code = local ?? serverError?.code ?? null;
  const canRetry = serverError === null || serverError.retryable || local !== null;
  const opens = view.opensServer === "company";
  // Bound to what the card says now: a new draft on the same card is confirmed again.
  const [confirmedHash, setConfirmedHash] = useState("");
  const confirmed = confirmedHash === view.actionHash;
  const mustConfirm = view.confirm === true && view.api !== undefined;
  return (
    <SealedKeyField
      language={language}
      compact={compact}
      opens={opens}
      busy={busy}
      blocked={mustConfirm && !confirmed}
      canRetry={canRetry}
      label={connectText(language, "secret_field", { service: view.service })}
      cta={connectText(language, "secret_cta")}
      error={code !== null ? copyNodes(language, errorKey(code), { service: view.service }) : null}
      onSubmit={(value) =>
        secret.submit(value, {
          requestId: view.requestId,
          actionHash: view.actionHash,
          ...(mustConfirm && confirmed ? { confirmed: true } : {}),
        })
      }
      lead={(audienceId, opensId) => (
        <>
          <p tabIndex={-1} className={cn(BODY, "outline-none")}>
            {view.api?.auth === "company_sign_in"
              ? copyNodes(language, "api_app_credentials")
              : view.api?.auth === "basic"
                ? copyNodes(language, "api_basic")
                : view.hint
                  ? copyNodes(language, "secret_lead_hint", { service: view.service, hint: view.hint })
                  : copyNodes(language, "secret_lead", { service: view.service })}
          </p>
          {view.api ? <ApiConnectorPreview api={view.api} language={language} /> : null}
          {view.source ? <SourceLine language={language} source={view.source} /> : null}
          {view.unreviewed ? <UnreviewedLine language={language} unreviewed={view.unreviewed} /> : null}
          <p id={audienceId} data-testid="connect-audience" className={HINT}>
            {audienceLine(language, view.audience)}
            {"messageId" in host && view.audience.kind === "me" && !view.unreviewed
              ? ". " + connectText(language, "private_reads")
              : null}
          </p>
          {opens ? (
            <p id={opensId} data-testid="connect-opens-server" className={HINT}>
              {copyNodes(language, "opens_to_company", { service: view.service })}
            </p>
          ) : null}
          {mustConfirm && view.api && canRetry ? (
            <ApiConnectorConfirm
              host={view.api.host}
              language={language}
              checked={confirmed}
              disabled={busy}
              onChange={(on) => setConfirmedHash(on ? view.actionHash : "")}
            />
          ) : null}
        </>
      )}
    />
  );
}

export function SealedKeyField({
  language,
  compact = false,
  busy,
  blocked = false,
  canRetry = true,
  advanced = false,
  opens = false,
  label,
  cta,
  lead,
  error,
  onSubmit,
}: {
  language: ConnectLanguage;
  /** The chat's compact frame already insets it (`bodyOf`). */
  compact?: boolean;
  busy: boolean;
  /** Something above the field must be confirmed first (ADR-0194): the key stays in the field until then. */
  blocked?: boolean;
  canRetry?: boolean;
  advanced?: boolean;
  opens?: boolean;
  label: string;
  cta: string;
  lead: (audienceId: string, opensId: string) => ReactNode;
  error: ReactNode;
  onSubmit: (value: string) => void;
}) {
  const id = useId();
  const fieldId = `${id}-field`;
  const storeId = `${id}-store`;
  const errorId = `${id}-error`;
  const opensId = `${id}-opens`;
  const audienceId = `${id}-audience`;

  const field = useRef<HTMLInputElement>(null);
  // Booleans only: whether the field holds anything, and whether the key is shown on this screen.
  const [filled, setFilled] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const invalid = Boolean(error);

  // A rejected key: the empty field takes focus so the person can paste again.
  useEffect(() => {
    if (invalid && canRetry) field.current?.focus();
  }, [invalid, canRetry]);

  const submit = () => {
    const input = field.current;
    if (!input || busy || blocked) return;
    const value = input.value.trim();
    input.value = "";
    setFilled(false);
    setRevealed(false);
    if (value) onSubmit(value);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    submit();
  };

  const showLabel = connectText(language, revealed ? "secret_hide" : "secret_show");
  const checking = connectText(language, "secret_checking");

  return (
    <div className="min-w-0" aria-busy={busy || undefined}>
      <div className={bodyOf(compact)}>
        {lead(audienceId, opensId)}
        {canRetry ? (
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={fieldId}>{label}</Label>
            <div className="flex min-w-0 items-center gap-2">
              <Input
                ref={field}
                id={fieldId}
                data-testid="connect-secret-field"
                type={revealed ? "text" : "password"}
                autoComplete={advanced ? "off" : "new-password"}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                inputMode="text"
                readOnly={busy}
                aria-invalid={invalid || undefined}
                aria-describedby={[
                  storeId,
                  advanced ? null : audienceId,
                  opens ? opensId : null,
                  invalid ? errorId : null,
                ]
                  .filter(Boolean)
                  .join(" ")}
                onInput={(e) => setFilled(e.currentTarget.value.trim() !== "")}
                onKeyDown={onKeyDown}
                onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest" })}
                className="min-w-0 flex-1 max-lg:h-11"
              />
              <Tooltip content={showLabel}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  data-testid="connect-secret-toggle"
                  aria-label={connectText(language, "secret_show")}
                  aria-pressed={revealed}
                  disabled={busy}
                  onClick={() => setRevealed(!revealed)}
                  className="max-lg:size-11"
                >
                  {revealed ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                </Button>
              </Tooltip>
            </div>
            <p id={storeId} data-testid="connect-secure-store" className={HINT}>
              {connectText(language, "secure_store")}
            </p>
          </div>
        ) : null}
        {error ? (
          <p id={errorId} data-testid="connect-error" className={BODY}>
            {error}
          </p>
        ) : null}
        <p className="sr-only" aria-live="polite">
          {busy ? checking : ""}
        </p>
      </div>
      {canRetry ? (
        <div className={footerOf(compact)}>
          <div className={FOOTER_ROW}>
            <Button
              type="button"
              variant="default"
              data-testid="connect-secret-submit"
              aria-describedby={
                advanced ? storeId : [audienceId, opens ? opensId : null].filter(Boolean).join(" ")
              }
              disabled={busy || blocked || !filled}
              onClick={submit}
              className={ACTION}
            >
              {busy ? <Spinner className="motion-reduce:animate-none" /> : null}
              {busy ? checking : cta}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
