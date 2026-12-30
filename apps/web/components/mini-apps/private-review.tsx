"use client";

import {
  canonicalJson,
  Id,
  inspectionExample,
  type MiniAppDraft,
  miniAppSample,
  sampleAppSnapshot,
} from "@ocw/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { dateTimeText } from "@/lib/clock";
import { useMemberProfile } from "@/lib/member-queries";
import { discardAppDraft, draftSourceUrl, loadDraftSource, useAppDraft } from "@/lib/mini-app-queries";
import { MiniAppFrame } from "./mini-app-frame";
import { useVerifiedViewer } from "./mini-apps";
import { ReviewChanges } from "./release-history";

const unavailable = {
  setup: "This app does not exist or is not shared with you.",
  unavailable: "This app is unavailable.",
  unsupported: "This mini app contains unsupported content.",
  empty: "No mini apps to show.",
};
export function ReviewUnavailable({ reason }: { reason: keyof typeof unavailable }) {
  return (
    <div className="space-y-3 p-5">
      <p role="status">{unavailable[reason]}</p>
      <Link className="inline-flex min-h-11 items-center text-primary underline" href="/mini-apps">
        Back to Mini apps
      </Link>
    </div>
  );
}

export function DraftDetails({ draft, author }: { draft: MiniAppDraft; author?: string | undefined }) {
  const state = {
    published: "Published",
    rejected: "Rejected",
    private: "Private draft",
    pending: "In review",
  }[draft.state];
  return (
    <div className="space-y-4 text-sm">
      <p className="font-medium text-foreground">Private preview · Sample data</p>
      <p className="text-muted-foreground">
        Outside content. Inspect the source before requesting a release.
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 [&_dd]:min-w-0 [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
        <dt>Author</dt>
        <dd>{author ?? draft.authorId}</dd>
        <dt>Submitted</dt>
        <dd>
          <time dateTime={draft.submittedAt}>{dateTimeText(new Date(draft.submittedAt))}</time>
        </dd>
        <dt>Status</dt>
        <dd>{state}</dd>
        <dt>Audience</dt>
        <dd>{draft.state === "pending" ? "Author and assigned reviewers" : "Only you"}</dd>
        <dt>Base</dt>
        <dd>{draft.base ? "Release " + draft.base.generation : "First release"}</dd>
        <dt>Version</dt>
        <dd>
          <details>
            <summary className="cursor-pointer font-mono">{draft.digest.slice(0, 12)}…</summary>
            <span className="select-all font-mono text-xs">{draft.digest}</span>
          </details>
        </dd>
      </dl>
      {!draft.canRequest && draft.state === "private" && (
        <p role="alert">The data changed after this preview.</p>
      )}
      <h3 className="font-semibold">Requested access</h3>
      <ul className="divide-y">
        {draft.manifest.collections.map((c) => {
          const read = c.operations.filter((op) => ["get", "query", "count", "subscribe"].includes(op));
          const write = c.operations.filter((op) => ["create", "update", "delete"].includes(op));
          return (
            <li key={c.id} className="space-y-1 py-2 wrap-anywhere">
              <strong className="font-medium">{c.label}</strong>
              <p className="text-muted-foreground">
                {c.source.kind === "board"
                  ? "Board"
                  : c.source.kind === "submissions"
                    ? "Form submissions"
                    : "App documents"}{" "}
                · {c.mode === "personal" ? "Only you" : c.mode === "shared" ? "Shared" : "Edit your own"}
              </p>
              {read.length > 0 && <p>Read · {read.join(", ")}</p>}
              {write.length > 0 && <p>Write · {write.join(", ")}</p>}
              {c.operations.includes("export") && <p>Export CSV</p>}
              <details>
                <summary className="cursor-pointer">Fields</summary>
                <ul>
                  {c.fields.map((field) => (
                    <li key={field.id}>
                      {field.label} · {field.type}
                      {field.writable ? " · Editable" : ""}
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function DraftSource({ source, href }: { source: string; href: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-3">
      <a
        className="inline-flex min-h-11 items-center self-start font-medium text-primary text-sm underline"
        href={href}
        download="mini-app-source.txt"
        referrerPolicy="no-referrer"
      >
        Download source
      </a>
      <textarea
        aria-label="Candidate source"
        readOnly
        spellCheck={false}
        autoComplete="off"
        rows={22}
        value={source}
        className="max-h-[65dvh] w-full min-w-0 resize-y select-text overflow-auto whitespace-pre-wrap break-all rounded-lg border bg-muted/30 p-3 font-mono text-xs leading-relaxed"
      />
    </div>
  );
}

function SourcePanel({ draft }: { draft: MiniAppDraft }) {
  const [source, setSource] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void loadDraftSource(draft, signal)
      .then((text) => {
        if (!signal.aborted) setSource(text);
      })
      .catch(() => {
        if (!signal.aborted) setSource(null);
      });
    return () => controller.abort();
  }, [draft]);
  return source === undefined ? (
    <p role="status">Checking source…</p>
  ) : source === null ? (
    <ReviewUnavailable reason="unavailable" />
  ) : (
    <DraftSource source={source} href={draftSourceUrl(draft.versionId)} />
  );
}

function Discard({ draft }: { draft: MiniAppDraft }) {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  if (!draft.canDiscard) return null;
  const discard = async () => {
    setSaving(true);
    try {
      await discardAppDraft(draft.versionId);
      router.replace("/mini-apps?tab=drafts");
    } catch {
      setFailed(true);
      setSaving(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!saving) setOpen(value);
      }}
    >
      <DialogTrigger render={<Button variant="ghost" className="min-h-11" />}>Discard draft</DialogTrigger>
      <DialogContent>
        <DialogTitle>Discard draft?</DialogTitle>
        <DialogDescription>
          This closes the private preview. Published versions will stay available.
        </DialogDescription>
        {failed && <p role="alert">This app is unavailable.</p>}
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={saving} onClick={discard}>
            Discard draft
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Match reviewed fixture shapes, never a production board or its live data.
 * The source kind and stable binding IDs do not affect this local projection. */
export function privateDraftSample(draft: Pick<MiniAppDraft, "manifest" | "view">) {
  const data = sampleAppSnapshot(draft.manifest, draft.view);
  const reviewed = miniAppSample(0);
  for (const collection of draft.manifest.collections) {
    if (collection.source.kind === "submissions" || !collection.operations.includes("query")) continue;
    const example = inspectionExample.manifest.collections.find((c) => c.alias === collection.alias);
    const page = reviewed.pages[collection.alias];
    if (example && page && canonicalJson(example.fields) === canonicalJson(collection.fields))
      data.pages[collection.alias] = page;
  }
  return data;
}

export function PrivateCandidate({
  draft,
  origin,
  actions,
}: {
  draft: MiniAppDraft;
  origin: string;
  actions?: ReactNode;
}) {
  const [tab, setTab] = useState("details");
  const [failed, setFailed] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const author = useMemberProfile(draft.authorId);
  const sample = useMemo(() => privateDraftSample(draft), [draft]);
  const close = (error = false) => {
    setTab("details");
    setFailed(error);
    trigger.current?.focus();
  };
  const summary = <DraftDetails draft={draft} author={author.data?.displayName} />;
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader title={draft.title} description="Private draft" />
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-y-auto min-[960px]:grid-cols-[minmax(0,1fr)_360px]">
        <Tabs
          variant="underline"
          value={tab}
          onValueChange={(v) => {
            setFailed(false);
            setTab(String(v));
          }}
          className="min-h-0 gap-3 px-4 pb-4 sm:px-6"
        >
          <div className="flex flex-wrap items-center gap-2 border-b min-[960px]:hidden">
            {actions}
            <Discard draft={draft} />
          </div>
          <TabsList aria-label="Review draft">
            <TabsTrigger value="details">Details</TabsTrigger>
            <TabsTrigger ref={trigger} value="preview">
              Preview
            </TabsTrigger>
            <TabsTrigger value="source">Source</TabsTrigger>
          </TabsList>
          {failed && <p role="alert">This app is unavailable.</p>}
          <TabsContent value="details" className="overflow-auto pb-4">
            <div className="min-[960px]:hidden">{summary}</div>
            <div className="hidden max-w-xl space-y-3 py-5 min-[960px]:block">
              <h2 className="font-semibold">Review draft</h2>
              <p className="text-muted-foreground text-sm">
                Preview this version with sample data. The preview cannot open workspace records or save
                changes.
              </p>
              <Button variant="outline" onClick={() => setTab("preview")}>
                Preview app
              </Button>
            </div>
          </TabsContent>
          <TabsContent value="preview" className="min-h-0 flex-1 data-[hidden]:hidden">
            {tab === "preview" && (
              <div className="flex h-full min-h-80 flex-col">
                <div className="flex items-center justify-between gap-2 border-b">
                  <h2 className="font-medium text-sm">Private preview · Sample data</h2>
                  <Button className="min-h-11" variant="ghost" onClick={() => close()}>
                    Close
                  </Button>
                </div>
                <MiniAppFrame
                  title="Private preview"
                  mode="sample"
                  origin={origin}
                  snapshot={sample}
                  onClose={(reason) => close(reason === "failed")}
                />
              </div>
            )}
          </TabsContent>
          <TabsContent value="source">{tab === "source" && <SourcePanel draft={draft} />}</TabsContent>
        </Tabs>
        <aside aria-label="Draft details" className="hidden min-h-0 flex-col border-l min-[960px]:flex">
          <div className="flex-1 overflow-auto p-5">{summary}</div>
          <div className="flex flex-wrap gap-2 border-t p-3">
            {actions}
            <Discard draft={draft} />
          </div>
        </aside>
      </div>
    </section>
  );
}

export function PrivateReview({ viewer, appId, id }: { viewer: string | null; appId: string; id: string }) {
  const origin = useVerifiedViewer(viewer);
  const valid = Id.safeParse(appId).success && Id.safeParse(id).success;
  const draft = useAppDraft(appId, id, Boolean(origin) && valid);
  if (!valid || draft.isError) return <ReviewUnavailable reason="unavailable" />;
  if (origin === null) return <ReviewUnavailable reason="setup" />;
  if (!origin || !draft.data)
    return (
      <p className="p-5" role="status">
        Checking draft…
      </p>
    );
  return (
    <PrivateCandidate
      key={id}
      draft={draft.data}
      origin={origin}
      actions={<ReviewChanges draft={draft.data} />}
    />
  );
}
