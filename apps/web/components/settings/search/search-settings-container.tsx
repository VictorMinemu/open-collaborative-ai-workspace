"use client";
import { toast } from "sonner";
import { isApiError } from "@/lib/api";
import { usePermissions } from "@/lib/permissions";
import { useReindex, useSearchSettings } from "@/lib/search-settings-queries";
import { OFFLINE_SENTENCE } from "@/lib/skills-model";
import { SearchSettingsFrame } from "../settings-primitives";
import { SearchSettings } from "./search-settings";

export function reindexError(error: unknown) {
  if (isApiError(error, 409) && error.code === "reindex_running") return "A reindex is already running.";
  if (isApiError(error, 422) && error.code === "not_set_up") return "Set up meaning search first.";
  if (isApiError(error) && error.isNetwork) return OFFLINE_SENTENCE;
  return "Couldn't start the reindex. Try again.";
}

export function SearchSettingsContainer() {
  const permissions = usePermissions();
  const allowed = !permissions.isError && permissions.data?.permissions.includes("provider.manage") === true;
  const query = useSearchSettings(allowed);
  const start = useReindex();
  async function reindex() {
    if (!allowed || start.isPending) return;
    if (navigator.onLine === false) {
      toast.error(OFFLINE_SENTENCE);
      return;
    }
    try {
      await start.mutateAsync();
      toast.success("Reindex started. Progress shows on this page.");
    } catch (error) {
      toast.error(reindexError(error));
    }
  }
  return (
    <SearchSettingsFrame checking={permissions.isPending} allowed={allowed} query={query}>
      {query.data ? <SearchSettings view={query.data} pending={start.isPending} onReindex={reindex} /> : null}
    </SearchSettingsFrame>
  );
}
