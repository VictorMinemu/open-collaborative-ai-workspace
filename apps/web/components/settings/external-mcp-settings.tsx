"use client";
import {
  type ExternalMcpScope,
  Id,
  type McpPolicyUpdate,
  type McpSettings,
  mcpPolicyAction,
  OcwMcpTarget,
} from "@ocw/contracts";
import { useId, useState } from "react";
import { type PrivateChange, PrivateConfirmation } from "@/components/keychain/private-confirmation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { mcpOperationLabels, readSettings, usePrivateView, writeSettings } from "@/lib/external-mcp";
import { usePermissions } from "@/lib/permissions";
import { useMe } from "@/lib/queries";
import { McpOperations, targetName, targetNames } from "./external-mcp-options";

type Settings = Extract<McpSettings, { status: "configured" }>;
type Client = Settings["clients"][number];
type Update = (change: McpPolicyUpdate, client: Client) => Promise<void>;

export function policyChange(
  settings: Settings,
  client: Client,
  enabled: boolean,
  scopes: ExternalMcpScope[],
  resources: OcwMcpTarget[],
): McpPolicyUpdate {
  return {
    generation: settings.generation,
    expectedRevision: client.revision,
    clientId: client.id,
    enabled,
    scopes: enabled ? scopes : [],
    resources: enabled ? resources : [],
  };
}
function PolicyEditor({
  settings,
  client,
  onUpdate,
}: {
  settings: Settings;
  client: Client;
  onUpdate: Update;
}) {
  const [scopes, setScopes] = useState(client.scopes);
  const [resources, setResources] = useState(client.resources);
  const [kind, setKind] = useState<OcwMcpTarget["kind"]>("conversation");
  const [id, setId] = useState("");
  const heading = useId();
  const possible = Id.safeParse(id.trim());
  const duplicate = resources.some((r) => r.id === id.trim());
  return (
    <section aria-labelledby={heading} className="grid min-w-0 gap-4 rounded-xl border bg-card p-4">
      <div>
        <h3 className="break-words font-medium" id={heading}>
          {client.name} · {client.enabled ? "Enabled" : "Off"}
        </h3>
        <p className="break-all text-muted-foreground text-xs">
          {client.id} · Revision {client.revision}
        </p>
      </div>
      <McpOperations scopes={scopes} onChange={setScopes} />
      <div className="grid min-w-0 gap-2">
        <h4 className="font-medium text-sm">Permitted resources</h4>
        <p className="text-muted-foreground text-sm">
          Add each workspace ID separately. An empty list gives no access to workspace content.
        </p>
        {resources.map((r) => (
          <div className="flex min-w-0 items-center justify-between gap-2 text-sm" key={r.id}>
            <span className="min-w-0 break-all">{targetName(r)}</span>
            <Button
              variant="outline"
              size="sm"
              type="button"
              aria-label={`Remove ${targetName(r)}`}
              className="max-sm:min-h-11"
              onClick={() => setResources(resources.filter((x) => x.id !== r.id))}
            >
              Remove
            </Button>
          </div>
        ))}
        <div className="flex flex-col gap-2 sm:flex-row">
          <select
            className="min-h-11 rounded-md border bg-background px-3 text-sm sm:min-h-9"
            aria-label="Resource type"
            value={kind}
            onChange={(e) => setKind(OcwMcpTarget.shape.kind.parse(e.target.value))}
          >
            {OcwMcpTarget.shape.kind.options.map((k) => (
              <option key={k} value={k}>
                {targetNames[k]}
              </option>
            ))}
          </select>
          <Input
            aria-label="Resource ID"
            placeholder="Resource ID"
            value={id}
            maxLength={36}
            onChange={(e) => setId(e.currentTarget.value)}
          />
          <Button
            variant="outline"
            type="button"
            className="max-sm:min-h-11"
            disabled={!possible.success || duplicate || resources.length >= 100}
            onClick={() => {
              if (possible.success && !duplicate) {
                setResources([...resources, { kind, id: possible.data }]);
                setId("");
              }
            }}
          >
            Add resource
          </Button>
        </div>
        {id && (!possible.success || duplicate) ? (
          <p role="status" className="text-muted-foreground text-sm">
            {duplicate ? "Already selected." : "Enter an exact workspace ID."}
          </p>
        ) : null}
      </div>
      {client.enabled ? (
        <p className="text-muted-foreground text-sm">
          Changing or disabling access revokes existing grants. People will need to consent again.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className="max-sm:min-h-11"
          disabled={!scopes.length || !!id}
          onClick={() => void onUpdate(policyChange(settings, client, true, scopes, resources), client)}
        >
          {client.enabled ? "Review changes" : "Enable access"}
        </Button>
        {client.enabled ? (
          <Button
            type="button"
            variant="outline"
            className="max-sm:min-h-11"
            onClick={() => void onUpdate(policyChange(settings, client, false, [], []), client)}
          >
            Disable access
          </Button>
        ) : null}
      </div>
    </section>
  );
}
export function ExternalMcpPolicyView({ settings, onUpdate }: { settings: McpSettings; onUpdate: Update }) {
  return (
    <section aria-label="External access to Tandem" className="grid min-w-0 gap-4 border-t pt-6">
      <h2 className="font-semibold text-lg">External access to Tandem</h2>
      {settings.status === "off" ? (
        <p className="text-muted-foreground text-sm">
          <strong>Off</strong> · Your operator must configure an authorization server before you can enable an
          external client.
        </p>
      ) : (
        <>
          <p className="text-sm">
            Choose what each reviewed client can request. People must approve their own access.
          </p>
          <dl className="grid min-w-0 gap-1 text-sm">
            <dt className="text-muted-foreground">Issuer</dt>
            <dd className="break-all">{settings.issuer}</dd>
            <dt className="text-muted-foreground">Resource</dt>
            <dd className="break-all">{settings.resource}</dd>
            <dt className="sr-only">Policy generation</dt>
            <dd>Generation {settings.generation}</dd>
          </dl>
          {settings.clients.map((client) => (
            <PolicyEditor
              key={`${settings.generation}/${client.id}/${client.revision}`}
              settings={settings}
              client={client}
              onUpdate={onUpdate}
            />
          ))}
        </>
      )}
    </section>
  );
}
function Administration() {
  const { view, problem, setProblem, publish, refresh } = usePrivateView(readSettings);
  const [change, setChange] = useState<PrivateChange | null>(null);
  const update: Update = async (body, client) => {
    if (view?.status !== "configured") return;
    const summary = body.enabled
      ? `Allow ${client.name} to request ${body.scopes.map((op) => mcpOperationLabels[op]).join(", ")} for ${body.resources.length} selected resources. People must consent again.`
      : `Disable ${client.name} and revoke all current grants for this client. People must consent again.`;
    setChange({
      action: await mcpPolicyAction(view.organizationId, body),
      summary,
      apply: async (proof: string, signal: AbortSignal) => {
        const result = await writeSettings(body, proof, signal);
        if (!signal.aborted) publish(result);
      },
      onError: (status) => {
        setProblem(
          status === 409
            ? "Another administrator changed this policy. Refresh and review it again."
            : "Could not save this policy. Check the settings and try again.",
        );
      },
    });
  };
  return (
    <div className="mx-auto grid w-full max-w-4xl gap-3 px-4 pb-8 sm:px-6">
      {problem ? (
        <div role="alert" className="grid justify-items-start gap-2 text-sm">
          {problem}
          <Button variant="outline" onClick={refresh}>
            Refresh
          </Button>
        </div>
      ) : null}
      {view ? <ExternalMcpPolicyView settings={view} onUpdate={update} /> : null}
      {change ? <PrivateConfirmation change={change} onClose={() => setChange(null)} /> : null}
    </div>
  );
}
export function ExternalMcpSettings() {
  const me = useMe({ enabled: false });
  const permissions = usePermissions();
  if (me.isError || permissions.isError || !me.data) return null;
  return permissions.data?.externalMcpAdmin && permissions.data.permissions.includes("mcp.manage") ? (
    <Administration key={`${me.data.sessionId}/${me.data.organization.id}`} />
  ) : null;
}
