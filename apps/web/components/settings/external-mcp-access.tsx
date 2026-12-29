"use client";
import { type McpAccess, mcpConsentAction } from "@ocw/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { type PrivateChange, PrivateConfirmation } from "@/components/keychain/private-confirmation";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import {
  beginExternalLink,
  consentToExternal,
  isReviewedReturn,
  mcpOperationLabels,
  readClientAccess,
  stopExternal,
  usePrivateView,
} from "@/lib/external-mcp";
import { useMe } from "@/lib/queries";
import { ExternalMcpConsent, type MemberAction, type MemberControls } from "./external-mcp-consent";
import { targetName } from "./external-mcp-options";

function stamp(value: string) {
  return (
    <time dateTime={value} suppressHydrationWarning>
      {dateTimeText(new Date(value))}
    </time>
  );
}
export function ExternalMcpAccessView({
  view,
  workspace,
  busy,
  onAction,
  revokedClientId,
}: MemberControls & { view: McpAccess; workspace: string; revokedClientId?: string | null }) {
  const pending = view.status === "configured" ? view.pending : null;
  const statusId = useId();
  const reconnect = useRef<HTMLButtonElement>(null);
  const withdrawn =
    view.status === "configured" && !pending && !view.grants.some((g) => g.clientId === revokedClientId)
      ? revokedClientId
      : null;
  useEffect(() => {
    // Wait until the server refresh removes the grant. Leave an intervening keyboard choice intact.
    if (withdrawn && !busy && document.activeElement === document.body) reconnect.current?.focus();
  }, [withdrawn, busy]);
  const selected = view.status === "configured" ? view.clients.find((c) => c.id === pending?.clientId) : null;
  return (
    <section aria-label="Connected Tandem clients" className="grid min-w-0 gap-4">
      <h2 className="font-semibold text-lg">Connected Tandem clients</h2>
      {view.status === "off" ? (
        <p className="text-muted-foreground text-sm">External access is off for this installation.</p>
      ) : (
        <>
          <p className="text-muted-foreground text-sm">
            Manage external clients for <strong>{workspace}</strong>. Only connect a client when you recognize
            the authorization server.
          </p>
          <dl className="grid min-w-0 gap-1 text-sm">
            <dt className="text-muted-foreground">Authorization server</dt>
            <dd className="break-all">{view.issuer}</dd>
            <dt className="text-muted-foreground">Workspace resource</dt>
            <dd className="break-all">{view.resource}</dd>
          </dl>
          {pending?.status === "verified" && selected ? (
            <ExternalMcpConsent
              key={pending.id}
              client={selected}
              pending={pending}
              busy={busy}
              onAction={onAction}
            />
          ) : pending ? (
            <div className="grid justify-items-start gap-2 text-sm">
              <p role="status">
                We couldn’t verify this connection. Check your workspace and account before trying again.
              </p>
              <Button
                type="button"
                className="max-sm:min-h-11"
                variant="outline"
                disabled={busy}
                onClick={() => void onAction({ kind: "pending", id: pending.id })}
              >
                Start again
              </Button>
            </div>
          ) : null}
          {view.grants.map((grant) => (
            <section
              key={grant.id}
              className="grid min-w-0 justify-items-start gap-3 rounded-xl border p-4 text-sm"
            >
              <h3 className="break-all font-medium">
                {view.clients.find((c) => c.id === grant.clientId)?.name ?? grant.clientId}
              </h3>
              <p>
                Issued {stamp(grant.issuedAt)} · Expires {stamp(grant.expiresAt)}
              </p>
              <ul className="grid gap-1">
                {grant.scopes.map((s) => (
                  <li key={s}>{mcpOperationLabels[s]}</li>
                ))}
                {grant.resources.map((r) => (
                  <li className="break-all" key={r.id}>
                    {targetName(r)}
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground">
                Revoking access stops future calls. It does not undo completed work.
              </p>
              <Button
                type="button"
                className="max-sm:min-h-11"
                variant="outline"
                disabled={busy}
                onClick={() => void onAction({ kind: "grants", id: grant.id })}
              >
                Revoke access
              </Button>
            </section>
          ))}
          {!pending
            ? view.clients
                .filter((c) => !view.grants.some((g) => g.clientId === c.id))
                .map((client) => (
                  <section
                    key={client.id}
                    className="grid min-w-0 justify-items-start gap-3 rounded-xl border p-4"
                  >
                    <h3 className="break-all font-medium">{client.name}</h3>
                    <p className="break-all text-muted-foreground text-sm">{client.id}</p>
                    {client.id === withdrawn ? (
                      <p id={statusId} role="status" className="text-sm font-medium">
                        Access revoked. This client can no longer act for you. Completed work remains.
                      </p>
                    ) : null}
                    <p className="text-muted-foreground text-sm">
                      Verify your account with the authorization server, then review the access you want to
                      give this client.
                    </p>
                    <Button
                      type="button"
                      className="max-sm:min-h-11"
                      ref={client.id === withdrawn ? reconnect : undefined}
                      aria-describedby={client.id === withdrawn ? statusId : undefined}
                      disabled={busy}
                      onClick={() => void onAction({ kind: "connect", client })}
                    >
                      Connect a client
                    </Button>
                  </section>
                ))
            : null}
          {!view.clients.length && !view.grants.length ? (
            <p className="text-muted-foreground text-sm">
              An administrator must enable a reviewed client for this workspace first.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
function Connections({ workspace }: { workspace: string }) {
  const { view, problem, setProblem, refresh } = usePrivateView(readClientAccess);
  const [change, setChange] = useState<PrivateChange | null>(null);
  const current = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [revokedClientId, setRevokedClientId] = useState<string | null>(null);
  useEffect(
    () => () => {
      current.current?.abort();
    },
    [],
  );
  const perform = async (action: MemberAction) => {
    if (current.current || view?.status !== "configured") return;
    const controller = new AbortController();
    const signal = controller.signal;
    current.current = controller;
    setBusy(true);
    setProblem("");
    setRevokedClientId(null);
    try {
      if (action.kind === "connect") {
        const result = await beginExternalLink(
          {
            clientId: action.client.id,
            expectedRevision: action.client.revision,
            generation: view.generation,
          },
          signal,
        );
        signal.throwIfAborted();
        if (!isReviewedReturn(view.issuer, result.url)) throw Error("Unexpected return");
        window.location.assign(result.url);
      } else if (action.kind === "consent") {
        const { body, client } = action;
        const expected = await mcpConsentAction(body);
        signal.throwIfAborted();
        setChange({
          action: expected,
          summary: `Allow ${client.name} to use ${body.scopes.map((s) => mcpOperationLabels[s]).join(", ")} in ${workspace} on ${body.resources.length} selected resources until ${dateTimeText(new Date(body.expiresAt))}.`,
          apply: async (proof: string, abort: AbortSignal) => {
            await consentToExternal(body, proof, abort);
            if (!abort.aborted) refresh();
          },
          onError: (status) =>
            setProblem(
              status === 409
                ? "Access changed. Refresh and review it again."
                : "Unable to confirm this access. Try again.",
            ),
        });
      } else {
        await stopExternal(action.kind, action.id, signal);
        if (!signal.aborted) {
          if (action.kind === "grants")
            setRevokedClientId(view.grants.find((g) => g.id === action.id)?.clientId ?? null);
          refresh();
        }
      }
    } catch {
      if (!signal.aborted) setProblem("Could not complete this request. Try again.");
    } finally {
      if (!signal.aborted) {
        current.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <div className="grid min-w-0 gap-3">
      {problem ? (
        <div role="alert" className="grid justify-items-start gap-2 text-sm">
          {problem}
          <Button type="button" variant="outline" onClick={refresh}>
            Refresh
          </Button>
        </div>
      ) : null}
      {view ? (
        <ExternalMcpAccessView
          revokedClientId={revokedClientId}
          workspace={workspace}
          view={view}
          busy={busy}
          onAction={perform}
        />
      ) : null}
      {change ? <PrivateConfirmation change={change} onClose={() => setChange(null)} /> : null}
    </div>
  );
}
export function ExternalMcpAccess() {
  const me = useMe({ enabled: false }).data;
  if (!me) return null;
  return <Connections key={`${me.sessionId}/${me.organization.id}`} workspace={me.organization.name} />;
}
