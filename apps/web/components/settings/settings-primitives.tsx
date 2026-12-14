"use client";
import type { UseQueryResult } from "@tanstack/react-query";
import { Globe, RefreshCw, TextSearch } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useId } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { isApiError } from "@/lib/api";
import { cn } from "@/lib/utils";

export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="grid gap-3" aria-labelledby={id}>
      <div>
        <h2 id={id} className="font-semibold text-[15px] tracking-tight">
          {title}
        </h2>
        {description ? <p className="mt-0.5 text-muted-foreground text-sm">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

export function SwitchRow({
  label,
  hint,
  checked,
  onChange,
  testId,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  testId: string;
}) {
  const id = useId();
  return (
    <li className="flex min-h-11 items-center justify-between gap-4 px-4 py-3">
      <span className="min-w-0">
        <span className="block font-medium text-sm">{label}</span>
        <span id={`${id}-hint`} className="block text-muted-foreground text-xs leading-snug">
          {hint}
        </span>
      </span>
      <Switch
        checked={checked}
        onCheckedChange={onChange}
        aria-label={label}
        aria-describedby={`${id}-hint`}
        data-testid={testId}
      />
    </li>
  );
}

export function NumberField({
  label,
  hint,
  value,
  min,
  max,
  error,
  onChange,
  testId,
  touch = false,
  groupLabel,
}: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  error?: string;
  onChange: (v: number) => void;
  testId: string;
  /** 44 px tall on phones (the Long tasks fields); the older fields keep their look. */
  touch?: boolean;
  /** A grid column carries the visible label on desktop. Name the row too for assistive technology. */
  groupLabel?: string;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <label htmlFor={id} className={cn("font-medium text-sm", groupLabel && "md:sr-only")}>
        {label}
      </label>
      <Input
        id={id}
        type="number"
        aria-label={groupLabel ? `${groupLabel}: ${label}` : undefined}
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={Number.isNaN(value) ? "" : String(value)}
        onChange={(e) => onChange(e.target.value === "" ? Number.NaN : Number(e.target.value))}
        aria-invalid={!!error}
        aria-describedby={`${id}-help`}
        data-testid={testId}
        className={cn(
          "w-full tabular-nums",
          groupLabel ? "max-lg:h-11 max-lg:text-base" : touch ? "h-11 sm:h-9 sm:max-w-40" : "h-9 sm:w-40",
        )}
      />
      <span id={`${id}-help`} className={cn("text-xs", error ? "text-destructive" : "text-muted-foreground")}>
        {error ?? hint}
      </span>
    </div>
  );
}

/** Both search settings pages use the sandbox page's loading, denied, and retry frames. */
export function SearchSettingsFrame({
  web = false,
  checking,
  allowed,
  query,
  children,
}: {
  web?: boolean;
  checking: boolean;
  allowed: boolean;
  query: Pick<UseQueryResult<unknown, unknown>, "isPending" | "isError" | "error" | "refetch" | "isFetching">;
  children: ReactNode;
}) {
  const name = web ? "web search" : "search";
  if (!checking && (!allowed || isApiError(query.error, 403)))
    return (
      <EmptyState
        icon={web ? Globe : TextSearch}
        title={`You can't manage ${name}`}
        description="Ask an admin of your organization."
      >
        <Link href="/settings" className={cn(buttonVariants({ variant: "outline" }), "max-lg:h-11")}>
          Back to settings
        </Link>
      </EmptyState>
    );
  const reload = () => void query.refetch();
  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
      {checking || query.isPending ? (
        <div
          aria-busy
          data-testid={web ? "web-search-loading" : "search-settings-loading"}
          className="grid gap-10"
        >
          {[1, 2, 3].map((n) => (
            <Skeleton
              key={n}
              className={cn("rounded-2xl motion-reduce:animate-none", web ? "h-40" : "h-32")}
            />
          ))}
        </div>
      ) : query.isError ? (
        <div className="rounded-xl border bg-card">
          {isApiError(query.error) && query.error.isNetwork ? (
            <ServerUnreachable
              onRetry={reload}
              retrying={query.isFetching}
              className="[&_button]:max-lg:min-h-11"
            />
          ) : (
            <div role="alert" className="flex flex-col items-center gap-3 px-6 py-10 text-center">
              <p className="text-sm">Couldn't load {name} settings.</p>
              <Button
                size="sm"
                variant="outline"
                className="max-lg:min-h-11"
                disabled={query.isFetching}
                onClick={reload}
              >
                <RefreshCw aria-hidden className={cn(query.isFetching && "motion-safe:animate-spin")} />
                Try again
              </Button>
            </div>
          )}
        </div>
      ) : (
        children
      )}
    </div>
  );
}
