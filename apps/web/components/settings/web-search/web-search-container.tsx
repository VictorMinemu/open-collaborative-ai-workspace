"use client";
import type { WebResearchSettingsPatch, WebResearchSettingsView } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CONFLICT_NOTICE } from "@/components/sandbox/settings/limits-form";
import { isApiError } from "@/lib/api";
import { usePermissions } from "@/lib/permissions";
import { OFFLINE_SENTENCE } from "@/lib/skills-model";
import {
  usePatchWebResearchSettings,
  useSpanishCheck,
  useStartSpanishCheck,
  useWebResearchSettings,
  webResearchKeys,
} from "@/lib/web-research-queries";
import { SearchSettingsFrame } from "../settings-primitives";
import { WebSearchSettings } from "./web-search-settings";

export function WebSearchContainer() {
  const permissions = usePermissions();
  const allowed = !permissions.isError && permissions.data?.permissions.includes("bot.manage") === true;
  const query = useWebResearchSettings(allowed);
  return (
    <SearchSettingsFrame web checking={permissions.isPending} allowed={allowed} query={query}>
      {query.data ? <Ready view={query.data} /> : null}
    </SearchSettingsFrame>
  );
}

type Change = Omit<WebResearchSettingsPatch, "version">;
export function changeNotice(view: WebResearchSettingsView, change: Change, error?: unknown) {
  if (isApiError(error, 409)) return CONFLICT_NOTICE;
  if (isApiError(error) && error.isNetwork) return OFFLINE_SENTENCE;
  if (isApiError(error, 422) && error.code === "last_provider")
    return "Keep at least one provider on. To stop web search, turn Internet off in Bot policy and Web off for AI chats.";
  if (change.researchLimits) return error ? "Couldn't save the limits. Try again." : "Research limits saved.";
  const provider = change.firstEngine ?? Object.keys(change.providers ?? {})[0];
  const name =
    view.providers.find((p) => p.id === provider)?.label ??
    (provider === "duckduckgo" ? "DuckDuckGo" : provider === "searxng" ? "SearXNG" : "the provider");
  if (error) return `Couldn't change ${name}. Try again.`;
  if (change.firstEngine) return `${name} is asked first.`;
  return Object.values(change.providers ?? {})[0]
    ? `${name} is on.`
    : `${name} is off. Bots and AI chats skip it.`;
}

function Ready({ view }: { view: WebResearchSettingsView }) {
  const client = useQueryClient();
  const { update, pending } = usePatchWebResearchSettings();
  const [conflict, setConflict] = useState(false);
  const latest = useSpanishCheck();
  const start = useStartSpanishCheck();
  const running = latest.data?.state === "running";
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && latest.data?.state === "done") {
      if (latest.data.score !== undefined)
        toast.success(`Spanish check finished: ${latest.data.score} of 50.`);
      void client.invalidateQueries({ queryKey: webResearchKeys.settings });
    }
    wasRunning.current = running;
  }, [client, latest.data, running]);

  async function save(change: Change) {
    if (view.off) return;
    if (navigator.onLine === false) {
      toast.error(OFFLINE_SENTENCE);
      return;
    }
    try {
      await update.mutateAsync({ ...change, version: view.version });
      if (change.researchLimits) setConflict(false);
      toast.success(changeNotice(view, change));
    } catch (error) {
      if (change.researchLimits && isApiError(error, 409)) setConflict(true);
      toast.error(changeNotice(view, change, error));
    }
  }

  async function run() {
    if (view.off || start.isPending || running) return;
    if (navigator.onLine === false) {
      toast.error(OFFLINE_SENTENCE);
      return;
    }
    try {
      await start.mutateAsync();
      toast.success("Spanish check started.");
    } catch (error) {
      toast.error(
        isApiError(error, 409)
          ? "A check is already running."
          : isApiError(error) && error.isNetwork
            ? OFFLINE_SENTENCE
            : "Couldn't start the check. Try again.",
      );
    }
  }

  return (
    <WebSearchSettings
      view={view}
      pending={pending}
      conflict={conflict}
      onPatch={save}
      latest={latest.isError ? undefined : latest.data}
      starting={start.isPending}
      onRun={run}
      onRetryCheck={latest.isError ? () => void latest.refetch() : undefined}
    />
  );
}
