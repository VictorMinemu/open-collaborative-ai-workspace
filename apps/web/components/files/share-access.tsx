"use client";
import { type FileAccessPath, type FileShareAccess, reviewChoiceLabel } from "@ocw/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { accessLabel } from "@/lib/file-sharing-queries";

export function ShareAccess({
  access,
  onAction,
  busy,
}: {
  access: FileShareAccess;
  onAction: (grant: FileAccessPath, act: "narrow" | "revoke") => void;
  busy: boolean;
}) {
  const [removing, setRemoving] = useState<string | null>(null);
  return (
    <section className="grid gap-2 border-t pt-4" aria-label="Manage access">
      <h3 className="font-semibold">Manage access</h3>
      {!access.grants.length ? <p className="text-muted-foreground">No current grants.</p> : null}
      {access.grants.map((grant) => {
        const readers = access.readers.filter((r) => r.via.includes(grant.grantId));
        const kind = { person: "Person", team: "Team", channel: "Channel" }[grant.subject.kind];
        const role = grant.role === "editor" ? "Editor" : "Viewer";
        const show = removing === grant.grantId;
        return (
          <div key={grant.grantId} className="grid min-w-0 gap-2 border-b pb-3 last:border-none">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="wrap-anywhere font-medium">
                  <bdi>{accessLabel(grant)}</bdi>
                </p>
                <span className="text-muted-foreground text-xs">
                  {kind} · {role}
                </span>
              </div>
              <div className="flex flex-wrap gap-1">
                {grant.role === "editor" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="max-lg:min-h-11"
                    disabled={busy}
                    onClick={() => onAction(grant, "narrow")}
                  >
                    Change to viewer
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive max-lg:min-h-11"
                  disabled={busy || show}
                  onClick={() => setRemoving(grant.grantId)}
                >
                  Remove access
                </Button>
              </div>
            </div>
            {readers.length && grant.subject.kind !== "person" ? (
              <p className="wrap-anywhere text-muted-foreground text-xs">
                {readers.map(reviewChoiceLabel).join(", ")}
              </p>
            ) : null}
            {show ? (
              <div className="grid gap-2 rounded-lg border p-3">
                <p className="wrap-anywhere font-medium">
                  Remove access for <bdi>{accessLabel(grant)}</bdi>?
                </p>
                <p>This stops future access through this grant. Copies already received cannot be removed.</p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    className="max-lg:min-h-11"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setRemoving(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    className="max-lg:min-h-11"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => {
                      setRemoving(null);
                      onAction(grant, "revoke");
                    }}
                  >
                    Remove access
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
      {access.readers
        .filter((r) => r.via.length > 1)
        .map((r) => (
          <p key={r.id} className="wrap-anywhere text-muted-foreground text-xs">
            <bdi>{reviewChoiceLabel(r)}</bdi> can also open this through{" "}
            {access.grants
              .filter((g) => r.via.includes(g.grantId))
              .map((g) => (g.subject.kind === "person" ? "a direct grant" : accessLabel(g)))
              .join(", ")}
            .
          </p>
        ))}
    </section>
  );
}
