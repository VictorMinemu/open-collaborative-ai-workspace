"use client";
import type { ExternalMcpScope, McpAccess, McpConsent, OcwMcpTarget } from "@ocw/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import { McpOperations, targetName } from "./external-mcp-options";

export type AccessView = Extract<McpAccess, { status: "configured" }>;
export type Registered = AccessView["clients"][number];
export type MemberAction =
  | { kind: "connect"; client: Registered }
  | { kind: "consent"; body: McpConsent; client: Registered }
  | { kind: "pending" | "grants"; id: string };
export type MemberControls = { busy: boolean; onAction: (action: MemberAction) => Promise<void> };

export function ExternalMcpConsent({
  pending,
  client,
  busy,
  onAction,
}: MemberControls & { pending: NonNullable<AccessView["pending"]>; client: Registered }) {
  const [scopes, setScopes] = useState<ExternalMcpScope[]>([]);
  const [resources, setResources] = useState<OcwMcpTarget[]>([]);
  const [expiresAt, setExpiresAt] = useState("");
  const [expired, setExpired] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.max(0, Date.parse(pending.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [pending.expiresAt]);
  const cancel = () => void onAction({ kind: "pending", id: pending.id });
  if (expired)
    return (
      <div role="status" className="grid justify-items-start gap-2 text-sm">
        This confirmation expired.<Button onClick={cancel}>Start again</Button>
      </div>
    );
  return (
    <section className="grid min-w-0 gap-4 rounded-xl border bg-card p-4">
      <h3
        tabIndex={-1}
        ref={heading}
        className="rounded-sm font-medium outline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
      >
        Choose access for {client.name}
      </h3>
      <p className="text-muted-foreground text-sm">
        The client can use only the selected operations on resources you can still access. It cannot act as
        another member.
      </p>
      <McpOperations scopes={scopes} allowed={client.scopes} onChange={setScopes} />
      <fieldset className="min-w-0">
        <legend className="font-medium text-sm">Selected resources</legend>
        {client.resources.length === 0 ? (
          <p className="text-muted-foreground text-sm">No workspace content is available to this client.</p>
        ) : null}
        {client.resources.map((r) => (
          <label key={r.id} className="flex min-h-11 items-center gap-2 text-sm">
            <input
              className="size-4 shrink-0 accent-primary"
              type="checkbox"
              checked={resources.some((s) => s.id === r.id)}
              onChange={(e) =>
                setResources(
                  e.currentTarget.checked ? [...resources, r] : resources.filter((s) => s.id !== r.id),
                )
              }
            />
            <span className="break-all">{targetName(r)}</span>
          </label>
        ))}
      </fieldset>
      <label className="grid justify-items-start gap-1 text-sm">
        Access duration
        <select
          className="min-h-11 w-full rounded-md border bg-background px-3 sm:w-auto"
          defaultValue=""
          onChange={(e) => {
            const hours = Number(e.currentTarget.value);
            setExpiresAt(hours ? new Date(Date.now() + hours * 3600000).toISOString() : "");
          }}
        >
          <option value="">Choose a duration</option>
          <option value="1">One hour</option>
          <option value="24">One day</option>
          <option value="168">One week</option>
        </select>
      </label>
      {expiresAt ? (
        <p role="status" className="text-sm">
          Expires <time dateTime={expiresAt}>{dateTimeText(new Date(expiresAt))}</time>
        </p>
      ) : null}
      <p className="text-muted-foreground text-sm">
        Authorize the client after confirming. Older authorizations will not work.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className="max-sm:min-h-11"
          disabled={
            busy ||
            !scopes.length ||
            !expiresAt ||
            (!resources.length && scopes.some((s) => s !== "identity:read"))
          }
          onClick={() =>
            void onAction({
              kind: "consent",
              client,
              body: {
                pendingId: pending.id,
                generation: pending.generation,
                clientId: pending.clientId,
                expectedRevision: pending.revision,
                expiresAt,
                scopes,
                resources,
              },
            })
          }
        >
          Review access
        </Button>
        <Button type="button" variant="outline" className="max-sm:min-h-11" disabled={busy} onClick={cancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}
