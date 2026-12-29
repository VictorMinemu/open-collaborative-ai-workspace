"use client";

import { type AppearanceChoice, type AppearanceUpdate, DEFAULT_APPEARANCE } from "@ocw/contracts";
import { useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage, isApiError } from "@/lib/api";
import { useCompanyAppearance, useSetCompanyAppearance } from "@/lib/appearance";
import { AppearanceForm } from "./appearance-form";

/**
 * Settings › Company appearance: the defaults of everyone who has not chosen their own. Changes wait for Save, because
 * they reach the whole company; the API decides who may (`rule.manage`) and audits which values moved.
 */
export function CompanyAppearanceSettings() {
  const query = useCompanyAppearance();
  if (query.isPending) return <Skeleton className="h-[40rem] rounded-2xl" />;
  if (query.isError) {
    return isApiError(query.error, 403) ? (
      <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
        {errorMessage(query.error)}
      </p>
    ) : (
      <ServerUnreachable
        title="Couldn't load the company's appearance"
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  return <CompanyForm saved={query.data} />;
}

function CompanyForm({ saved }: { saved: AppearanceChoice }) {
  const [draft, setDraft] = useState<AppearanceUpdate>({});
  const save = useSetCompanyAppearance();
  const value = { ...saved, ...draft };
  const changed = Object.fromEntries(
    Object.entries(draft).filter(([key, v]) => v !== saved[key as keyof AppearanceChoice]),
  ) as AppearanceUpdate;
  const dirty = Object.keys(changed).length > 0;
  return (
    <>
      <AppearanceForm
        value={value}
        fallback={DEFAULT_APPEARANCE}
        resetLabel="Use the app's default"
        onChange={(change) => setDraft((d) => ({ ...d, ...change }))}
      />
      <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center justify-end gap-2 border-t bg-background px-4 py-3 sm:-mx-6 sm:px-6">
        <p className="mr-auto basis-full sm:flex-1 sm:basis-48 text-muted-foreground text-sm">
          Whoever chose their own look keeps it.
        </p>
        <Button
          variant="ghost"
          className="max-sm:h-11"
          disabled={!dirty || save.isPending}
          onClick={() => setDraft({})}
        >
          Discard
        </Button>
        <Button
          className="max-sm:h-11"
          data-testid="company-appearance-save"
          disabled={!dirty || save.isPending}
          onClick={() =>
            save.mutate(changed, {
              onSuccess: () => {
                setDraft({});
                toast.success("Saved for the company");
              },
              onError: (err) => toast.error(errorMessage(err)),
            })
          }
        >
          Save for everyone
        </Button>
      </div>
    </>
  );
}
