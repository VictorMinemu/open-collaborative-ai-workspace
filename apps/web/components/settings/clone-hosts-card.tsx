"use client";

import {
  CloneHostEntry,
  DEFAULT_CLONE_HOSTS,
  WORK_PROJECT_LIMITS,
  type WorkZonePolicyView,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { describedBy } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { useSaveCloneHosts, workZonePolicyKeys } from "@/lib/workzone-policy-queries";

/** The fixed words of the card (UI-SPEC § 7 and the Copywriting Contract's Clone hosts row). */
export const CLONE_HOSTS_COPY = {
  title: "Allowed sites for Git copies",
  description: "Members can start a project from a public Git address on these sites only.",
  inputName: "Site to allow",
  placeholder: "git.example.com",
  add: "Add site",
  remove: (host: string) => `Remove ${host}`,
  removed: (host: string) => `${host} removed`,
  undo: "Undo",
  pathError: "Enter a site like git.example.com, without a path.",
  duplicate: (host: string) => `${host} is already on the list.`,
  privateError: "Private and local addresses can't be added.",
  tooMany: `You can list up to ${WORK_PROJECT_LIMITS.cloneHostsMax} sites.`,
  empty: "No sites allowed. Members can only create empty projects.",
  restore: "Restore the defaults",
  restored: "Defaults restored",
  failed: "Couldn't change this setting. Try again.",
} as const;

const UNDO_MS = 6000;

export type NormalizedCloneHost = { ok: true; host: string } | { ok: false; error: string | null };

/**
 * What the admin typed, tidied: trimmed, lowercased, a leading `https://` and trailing `/` stripped. Then the fixed
 * errors: a path or anything that is not a site name, a local name or address, a site already listed, a list already
 * at `WORK_PROJECT_LIMITS.cloneHostsMax`. This is a convenience only; the API checks every entry against the egress rules and decides (T-07.22-19-02). An empty field
 * is no change (`error: null`).
 */
export function normalizeCloneHostInput(raw: string, existing: readonly string[]): NormalizedCloneHost {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/+$/, "");
  if (host === "") return { ok: false, error: null };
  if (host.includes("/")) return { ok: false, error: CLONE_HOSTS_COPY.pathError };
  const last = host.slice(host.lastIndexOf(".") + 1);
  if (host.startsWith("[") || /^\d+$/.test(last) || last === "localhost") {
    return { ok: false, error: CLONE_HOSTS_COPY.privateError };
  }
  if (!CloneHostEntry.safeParse(host).success) return { ok: false, error: CLONE_HOSTS_COPY.pathError };
  if (existing.includes(host)) return { ok: false, error: CLONE_HOSTS_COPY.duplicate(host) };
  if (existing.length >= WORK_PROJECT_LIMITS.cloneHostsMax)
    return { ok: false, error: CLONE_HOSTS_COPY.tooMany };
  return { ok: true, host };
}

/** The contract refused the list itself as too long (`CloneHostList` max: a `too_big` issue on the array, not an entry). */
function isListTooLong(details: unknown): boolean {
  return (
    Array.isArray(details) &&
    details.some(
      (d: unknown) =>
        typeof d === "object" &&
        d !== null &&
        (d as { keyword?: unknown }).keyword === "too_big" &&
        (d as { instancePath?: unknown }).instancePath === "/allowedCloneHosts",
    )
  );
}

/**
 * The API's refusal of a site in plain words. A list longer than the cap is the cap sentence; otherwise both the egress
 * check (`clone_host_refused`) and the contract grammar (`validation_error`, which refuses local names and address
 * literals before the handler runs) are the private sentence; anything else is the fixed retry sentence.
 */
export function cloneHostSaveError(err: unknown): string {
  if (isApiError(err, 400) && err.code === "validation_error" && isListTooLong(err.details)) {
    return CLONE_HOSTS_COPY.tooMany;
  }
  if (isApiError(err, 400) && (err.code === "clone_host_refused" || err.code === "validation_error")) {
    return CLONE_HOSTS_COPY.privateError;
  }
  return CLONE_HOSTS_COPY.failed;
}

/** The list is the four defaults, in any order. */
export function isDefaultCloneHosts(hosts: readonly string[]): boolean {
  return hosts.length === DEFAULT_CLONE_HOSTS.length && DEFAULT_CLONE_HOSTS.every((h) => hosts.includes(h));
}

type SaveOptions = { onSuccess?: () => void; onError?: (err: unknown) => void };
/** One save of the whole list (the card's mutation). */
export type SaveCloneHosts = (hosts: string[], options: SaveOptions) => void;

/**
 * Remove saves at once; the toast offers Undo for 6 s. Undo puts the site back where it was in the list as it is then
 * (a site added meanwhile stays). Reversible, so no confirmation dialog (UI-SPEC § 7).
 */
export function removeCloneHost(host: string, current: () => readonly string[], save: SaveCloneHosts): void {
  const before = current();
  const index = before.indexOf(host);
  if (index < 0) return;
  save(
    before.filter((h) => h !== host),
    {
      onSuccess: () =>
        toast(CLONE_HOSTS_COPY.removed(host), {
          duration: UNDO_MS,
          action: {
            label: CLONE_HOSTS_COPY.undo,
            onClick: () => {
              const now = current();
              if (now.includes(host)) return;
              const at = Math.min(index, now.length);
              save([...now.slice(0, at), host, ...now.slice(at)], {
                onError: () => toast.error(CLONE_HOSTS_COPY.failed),
              });
            },
          },
        }),
      onError: () => toast.error(CLONE_HOSTS_COPY.failed),
    },
  );
}

/** Restore the defaults: github.com, gitlab.com, bitbucket.org, codeberg.org. */
export function restoreDefaultCloneHosts(save: SaveCloneHosts): void {
  save([...DEFAULT_CLONE_HOSTS], {
    onSuccess: () => toast.success(CLONE_HOSTS_COPY.restored),
    onError: () => toast.error(CLONE_HOSTS_COPY.failed),
  });
}

/**
 * Settings › Work Zone policy › Allowed sites for Git copies (07.22-19, D-06, D-20, UI-SPEC § 7), anchored
 * `#clone-hosts`. Each change saves at once, on its own (not with the policy form's Save). The page is admin-only;
 * the API decides each write (`work_zone.manage`), checks every site against the egress rules and audits it.
 */
export function CloneHostsCard({ hosts }: { hosts: readonly string[] }) {
  const qc = useQueryClient();
  const mutation = useSaveCloneHosts();
  const inputId = useId();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const save: SaveCloneHosts = (next, options) => mutation.mutate(next, options);
  // Undo reads the list as it is when clicked, not as it was rendered.
  const current = () =>
    qc.getQueryData<WorkZonePolicyView>(workZonePolicyKeys.policy)?.allowedCloneHosts ?? hosts;

  function add(e: FormEvent) {
    e.preventDefault();
    const result = normalizeCloneHostInput(value, hosts);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    save([...hosts, result.host], {
      onSuccess: () => {
        setValue("");
        setError(null);
      },
      onError: (err) => setError(cloneHostSaveError(err)),
    });
  }

  const errorText = error ?? undefined;

  return (
    <section id="clone-hosts" data-testid="clone-hosts" className="grid scroll-mt-20 gap-3">
      <div>
        <h2 className="font-semibold text-[15px] tracking-tight">{CLONE_HOSTS_COPY.title}</h2>
        <p className="mt-0.5 text-muted-foreground text-sm">{CLONE_HOSTS_COPY.description}</p>
      </div>
      <div className="grid gap-3 rounded-2xl border bg-card p-4 shadow-xs">
        {hosts.length === 0 ? (
          <p className="rounded-xl border border-dashed px-3 py-3 text-[13px] text-muted-foreground">
            {CLONE_HOSTS_COPY.empty}
          </p>
        ) : (
          <ul aria-label="Allowed sites" className="divide-y rounded-xl border">
            {hosts.map((host) => (
              <li
                key={host}
                data-testid="clone-host-row"
                className="flex min-h-11 items-center justify-between gap-2 py-1 pr-1.5 pl-3"
              >
                <span className="min-w-0 truncate text-sm">{host}</span>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={CLONE_HOSTS_COPY.remove(host)}
                  data-testid="clone-host-remove"
                  className="shrink-0 text-muted-foreground hover:text-destructive max-md:size-11"
                  onClick={() => removeCloneHost(host, current, save)}
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={add} className="grid gap-2" noValidate>
          <div className="flex flex-wrap items-start gap-2">
            <Input
              id={inputId}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
              }}
              aria-label={CLONE_HOSTS_COPY.inputName}
              aria-invalid={error !== null}
              aria-describedby={describedBy(inputId, errorText)}
              placeholder={CLONE_HOSTS_COPY.placeholder}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              data-testid="clone-host-input"
              className="min-w-0 flex-1 basis-56 max-md:h-11"
            />
            <Button
              type="submit"
              variant="outline"
              disabled={mutation.isPending || value.trim() === ""}
              className="max-md:h-11"
              data-testid="clone-host-add"
            >
              {mutation.isPending ? <Spinner /> : <Plus />}
              {CLONE_HOSTS_COPY.add}
            </Button>
          </div>
          {errorText ? (
            <p id={`${inputId}-error`} role="alert" className="text-[13px] text-destructive">
              {errorText}
            </p>
          ) : null}
        </form>
        {isDefaultCloneHosts(hosts) ? null : (
          <div>
            <Button
              type="button"
              variant="link"
              className="h-auto p-0 text-[13px] max-md:min-h-11"
              disabled={mutation.isPending}
              onClick={() => restoreDefaultCloneHosts(save)}
              data-testid="clone-hosts-restore"
            >
              {CLONE_HOSTS_COPY.restore}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
