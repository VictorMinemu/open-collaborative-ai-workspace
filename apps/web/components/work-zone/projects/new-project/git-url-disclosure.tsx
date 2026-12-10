"use client";

import { ChevronRight, Globe } from "lucide-react";
import Link from "next/link";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { TOUCH } from "../../new-session-sections";
import { type CloneUrlFieldError, gitHostsHint } from "./model";

const FIELD_ID = "project-git-url";
const REGION_ID = "new-project-git";

/** What toggling the disclosure changes: opening shows the field; closing clears the URL and its error. */
export function gitTogglePatch(open: boolean): { gitOpen: boolean; url?: string; urlError?: undefined } {
  return open ? { gitOpen: false, url: "", urlError: undefined } : { gitOpen: true };
}

/**
 * "Start from a Git URL" (D-05, D-06, UI-SPEC § 2.3): closed by default; open, a public https address on one of the
 * organization's sites. The client check runs on blur and on submit; the API and the device decide again. `error` also
 * carries a server field error (plan 32); `errorKind: "host"` / `"server_host"` add the admins' way to the list.
 */
export function GitUrlDisclosure({
  open,
  url,
  hosts,
  error,
  errorKind,
  canManageWorkZone,
  disabled = false,
  onToggle,
  onUrlChange,
  onUrlBlur,
}: {
  open: boolean;
  url: string;
  hosts: readonly string[];
  error?: string | undefined;
  errorKind?: CloneUrlFieldError["kind"] | undefined;
  canManageWorkZone: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onUrlChange: (url: string) => void;
  onUrlBlur: () => void;
}) {
  const hint = gitHostsHint(hosts);
  const hintId = `${FIELD_ID}-hint`;
  const errorId = `${FIELD_ID}-error`;
  return (
    <div className="grid gap-3">
      <button
        type="button"
        data-testid="new-project-git-toggle"
        aria-expanded={open}
        aria-controls={REGION_ID}
        disabled={disabled}
        onClick={onToggle}
        className={cn(
          "inline-flex w-fit items-center gap-1 rounded-sm text-[13px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-60",
          TOUCH,
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        Start from a Git URL
      </button>
      {open ? (
        <div id={REGION_ID} className="grid gap-2">
          <FormField id={FIELD_ID} label="Git URL">
            <div className="relative">
              <Globe
                aria-hidden
                className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                id={FIELD_ID}
                data-testid="new-project-git-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://github.com/acme/site"
                value={url}
                disabled={disabled}
                onChange={(e) => onUrlChange(e.target.value)}
                onBlur={onUrlBlur}
                aria-invalid={!!error}
                aria-describedby={error ? `${errorId} ${hintId}` : hintId}
                className="pl-8 font-mono text-[13px] max-sm:h-11 max-sm:text-base"
              />
            </div>
          </FormField>
          {error ? (
            <p id={errorId} role="alert" className="text-[13px] text-destructive">
              {error}
              {(errorKind === "host" || errorKind === "server_host") && canManageWorkZone ? (
                <>
                  {" "}
                  <Link
                    href="/settings/work-zone-policy#clone-hosts"
                    className="underline underline-offset-4 outline-none hover:no-underline focus-visible:ring-[3px] focus-visible:ring-ring/40"
                  >
                    {errorKind === "host" ? "Edit the list" : "Add it in Settings › Work Zone policy."}
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
          <p id={hintId} className="text-[12px] text-muted-foreground">
            {hint}
          </p>
        </div>
      ) : null}
    </div>
  );
}
