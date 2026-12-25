"use client";

import { MeResponse, WorkPrompt } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "./api";
import { queryKeys, signedInMe, useMe } from "./queries";
import { useRealtimeStatus } from "./realtime";
import { draftScopeKey } from "./work-composer-drafts";
import { deliverHeldPrompts, keepHeldPromptsOf, useWorkOutbox } from "./work-outbox";
import { wzKeys } from "./workzone-queries";

const RETRY_MS = 5_000;

/** Delivers the held messages while the Work Zone is open, from whichever page the person moved to. */
export function useWorkOutboxDelivery() {
  const qc = useQueryClient();
  const scope = draftScopeKey(signedInMe(useMe({ enabled: false })));
  const open = useRealtimeStatus() === "open";
  const pending = useWorkOutbox(({ held }) => held.some((i) => i.scope === scope && i.state !== "failed"));
  useEffect(() => {
    if (scope) keepHeldPromptsOf(scope);
  }, [scope]);
  useEffect(() => {
    if (!scope || !open || !pending) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const done = await deliverHeldPrompts(
        scope,
        () => live,
        async () => {
          const me = await api.get("/api/v1/me", { schema: MeResponse, signal: AbortSignal.timeout(30_000) });
          const now = draftScopeKey(me);
          // The page still shows the previous account. The fresh answer replaces it everywhere.
          if (now !== scope) qc.setQueryData(queryKeys.me, me);
          return now;
        },
        async ({ sessionId, intent }) => {
          await api.post(`/api/v1/work-sessions/${sessionId}/prompts`, {
            body: intent,
            schema: WorkPrompt,
            signal: AbortSignal.timeout(30_000),
          });
          void qc.invalidateQueries({ queryKey: wzKeys.session(sessionId), exact: true });
        },
      );
      if (!done && live) timer = setTimeout(() => void run(), RETRY_MS);
    };
    void run();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [scope, open, pending, qc]);
}
