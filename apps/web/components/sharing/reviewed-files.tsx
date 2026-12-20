"use client";
import { EventTypes, TransferLinks, topic } from "@ocw/contracts";
import { useEffect, useState } from "react";
import { FileRefChip } from "@/components/files/file-ref-chip";
import { SharedFileChip } from "@/components/files/shared-file-chip";
import { privateRequest } from "@/lib/private-actions";
import { useMe } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";
import { useShareScope } from "@/lib/shared-visibility";

/** A link is a viewer-specific read. Never retain it on the message or in an offline cache. */
export function ReviewedFiles({ id, conversationId }: { id: string; conversationId: string }) {
  const who = useMe({ enabled: false });
  const scope = useShareScope();
  const current = who.isError || !scope ? undefined : who.data;
  const [generation, refresh] = useState(0);
  const key = current ? [scope, id, conversationId, generation].join("/") : null;
  const [state, setState] = useState<{ key: string } & TransferLinks>();
  const invalidate = () => {
    setState(undefined);
    refresh((n) => n + 1);
  };
  useTopic(current ? topic("org", current.organization.id) : null, (frame) => {
    if (
      frame.op === "ev" &&
      (frame.type === EventTypes.permissionRulesUpdated ||
        frame.type === EventTypes.memberUpdated ||
        frame.type === EventTypes.unitsUpdated)
    )
      invalidate();
  });
  useTopic(topic("conv", conversationId), (frame) => {
    if (
      frame.op === "ev" &&
      (frame.type === EventTypes.messageDeleted || frame.type === EventTypes.messageUpdated)
    )
      invalidate();
  });
  useEffect(() => {
    if (!key) return;
    let closed = false;
    let request: AbortController | undefined;
    const read = () => {
      request?.abort();
      if (document.hidden) {
        setState(undefined);
        return;
      }
      const controller = new AbortController();
      request = controller;
      void privateRequest(`/api/v1/transfers/links/${id}`, TransferLinks, {
        method: "GET",
        signal: controller.signal,
      })
        .then((answer) => {
          if (!closed && !controller.signal.aborted) setState({ key, ...answer });
        })
        .catch(() => {
          if (!closed && !controller.signal.aborted) setState(undefined);
        });
    };
    read();
    const hide = () => {
      request?.abort();
      setState(undefined);
    };
    document.addEventListener("visibilitychange", read);
    window.addEventListener("offline", hide);
    window.addEventListener("online", read);
    const timer = window.setInterval(read, 30000);
    return () => {
      closed = true;
      request?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("offline", hide);
      window.removeEventListener("online", read);
    };
  }, [id, key]);
  if (!key || !state || state.key !== key || (!state.links.length && !state.shared?.length)) return null;
  return (
    <div className="mt-1 flex min-w-0 flex-wrap gap-1">
      {state.shared?.map((ref) => (
        <SharedFileChip key={ref.itemId} target={ref} />
      ))}
      {state.links.map((link) =>
        link.readable ? (
          <FileRefChip key={JSON.stringify(link.ref)} fileRef={link} conversationId={conversationId} />
        ) : null,
      )}
    </div>
  );
}
