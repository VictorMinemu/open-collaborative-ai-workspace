"use client";

import {
  canonicalJson,
  miniAppLimits as limits,
  type MiniAppDetails,
  type MiniAppPublicProposal,
  type MiniAppPublicState,
  type MiniAppReview,
  type MiniAppRow,
  type MiniAppScope,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { LiveMiniApp } from "@/lib/mini-app-mount";
import { openLiveApp } from "@/lib/mini-app-queries";
import { previewChanges, requestRelease, reviewError } from "@/lib/mini-app-review-queries";
import { miniAppConnection, useRealtime } from "@/lib/realtime";
import { MiniAppPublicReview, validPublicReview } from "./mini-app-public-review";
import { PublicLinkControls, publicModes } from "./public-link-controls";

type Collection = MiniAppPublicState["collections"][number];
type Saving = (saving: boolean) => void;
type Page = { rows: MiniAppRow[]; cursor?: string };
type Reader = { mount: LiveMiniApp; correlation: string; seq: number };
function toggle<T>(items: T[], item: T, checked: boolean) {
  return checked ? [...items, item] : items.filter((value) => value !== item);
}

function Proposal({
  source,
  scope,
  setSaving,
}: {
  source: Collection;
  scope: MiniAppScope;
  setSaving: Saving;
}) {
  const realtime = useRealtime();
  const cache = useQueryClient();
  const session = useRef<Reader | null>(null);
  const controller = useRef<AbortController | null>(null);
  const [fields, setFields] = useState(
    source.mode === "submit" ? source.fields.filter((f) => f.required).map((f) => f.id) : [],
  );
  const [days, setDays] = useState(1);
  const [page, setPage] = useState<Page>();
  const [selected, setSelected] = useState<string[]>([]);
  const [review, setReview] = useState<MiniAppReview>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    return () => {
      active.abort();
      session.current?.mount.close();
      session.current = null;
    };
  }, []);
  const submit = source.mode === "submit";
  const pending = review?.status === "pending";
  const ready = fields.length > 0 && (submit || selected.length > 0);
  function clearRows() {
    session.current?.mount.close();
    session.current = null;
    setPage(undefined);
    setSelected([]);
    setReview(undefined);
    setNotice(undefined);
  }
  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    setSaving(true);
    setNotice(undefined);
    try {
      await action(signal);
    } catch (error) {
      if (!signal.aborted) {
        clearRows();
        setNotice(reviewError(error));
      }
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        setSaving(false);
      }
    }
  }
  async function load(signal: AbortSignal) {
    if (!realtime) throw new Error("Unavailable");
    let reader = session.current;
    if (!reader) {
      const mount = await openLiveApp({
        scope,
        signal,
        current: () => !signal.aborted,
        connect: miniAppConnection(realtime),
        confirm: async () => false,
        retry: async () => false,
        closed: () => {
          if (!signal.aborted) {
            clearRows();
            setNotice("This app is unavailable.");
          }
        },
      });
      signal.throwIfAborted();
      reader = { mount, seq: 0, correlation: crypto.randomUUID() };
      session.current = reader;
    }
    const result = await reader.mount.dispatch(
      {
        kind: "request",
        abi: 1,
        correlation: reader.correlation,
        seq: ++reader.seq,
        scope,
        call: {
          op: "ocw.db.query",
          alias: source.alias,
          query: { fields, limit: limits.pageRows, ...(page?.cursor ? { cursor: page.cursor } : {}) },
        },
      },
      signal,
    );
    signal.throwIfAborted();
    if (result.kind !== "page" || reader.mount.signal.aborted || session.current !== reader)
      throw new Error("Unavailable");
    setPage({ rows: result.rows, cursor: result.cursor });
  }
  async function preview(signal: AbortSignal) {
    if (!ready) return;
    const draft = { collectionId: source.id, fields, days };
    const proposal: MiniAppPublicProposal = submit
      ? { ...draft, mode: "submit" }
      : { ...draft, mode: "read", rows: selected };
    const request = { kind: "public" as const, scope, proposal };
    const result = await previewChanges(scope.appId, request, signal);
    signal.throwIfAborted();
    if (!validPublicReview(result) || canonicalJson(result.request) !== canonicalJson(request))
      throw new Error("Review changed");
    setReview(result);
  }
  async function ask(signal: AbortSignal) {
    if (review?.status !== "preview" || !validPublicReview(review)) throw new Error("Review changed");
    const pending = await requestRelease(review);
    signal.throwIfAborted();
    if (!validPublicReview(pending) || canonicalJson(review.projection) !== canonicalJson(pending.projection))
      throw new Error("Review changed");
    setReview(pending);
    void cache.invalidateQueries({ queryKey: ["approvals"] });
  }
  if (pending && review?.approvalId)
    return (
      <div className="grid gap-2 text-sm">
        <p role="status">Waiting for an independent administrator. No link has been created.</p>
        <Link className="text-primary-text underline" href={"/approvals/" + review.approvalId}>
          Review request
        </Link>
      </div>
    );
  if (review?.projection)
    return (
      <div className="grid min-w-0 gap-3">
        <MiniAppPublicReview
          projection={review.projection}
          releaseNumber={scope.generation}
          rowIds={selected}
        />
        <p className="text-sm">
          An independent administrator must approve this exact version. You can activate the link after
          approval.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => setReview(undefined)}>
            Edit selection
          </Button>
          <Button className="min-h-11" disabled={busy} onClick={() => void perform(ask)}>
            Request approval
          </Button>
        </div>
      </div>
    );
  return (
    <div className="grid min-w-0 gap-3 text-sm">
      <fieldset disabled={busy} className="min-w-0">
        <legend className="font-medium">Public fields</legend>
        {source.fields.map((f) => {
          const fixed = submit && f.required;
          return (
            <label className="flex min-h-11 items-center gap-2" key={f.id}>
              <input
                type="checkbox"
                checked={fields.includes(f.id)}
                disabled={fixed}
                onChange={(e) => {
                  clearRows();
                  setFields(toggle(fields, f.id, e.currentTarget.checked));
                }}
              />
              <span className="wrap-anywhere">
                {f.label}
                {fixed ? " · Required" : ""}
              </span>
            </label>
          );
        })}
      </fieldset>
      {!submit && (
        <>
          {page && (
            <fieldset className="min-w-0" disabled={busy}>
              <legend className="font-medium">Entries · {selected.length} selected</legend>
              {!page.rows.length && <p>No entries yet.</p>}
              <div className="max-h-60 min-w-0 divide-y overflow-y-auto">
                {page.rows.map((row) => (
                  <label key={row.id} className="flex min-h-11 items-start gap-2 py-3">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={selected.includes(row.id)}
                      disabled={!selected.includes(row.id) && selected.length >= limits.pageRows}
                      onChange={(e) => setSelected(toggle(selected, row.id, e.currentTarget.checked))}
                    />
                    <span className="wrap-anywhere min-w-0 whitespace-pre-wrap">
                      {fields.map((f) => String(row.values[f] ?? "—")).join(" · ")}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <div className="flex flex-wrap gap-2">
            {(!page || page.cursor) && (
              <Button
                className="min-h-11"
                variant="outline"
                disabled={busy || !fields.length || !realtime}
                onClick={() => void perform(load)}
              >
                {page ? "Next entries" : "Choose entries"}
              </Button>
            )}
            {page && (
              <Button variant="outline" className="min-h-11" disabled={busy} onClick={clearRows}>
                Reset entries
              </Button>
            )}
          </div>
        </>
      )}
      <label className="grid min-w-0 gap-1">
        Link lifetime
        <select
          value={days}
          disabled={busy}
          className="min-h-11 rounded-md border bg-background px-3 text-base"
          onChange={(e) => setDays(Number(e.currentTarget.value))}
        >
          {Array.from({ length: limits.publicDays }, (_, i) => i + 1).map((d) => (
            <option key={d} value={d}>
              {d} {d === 1 ? "day" : "days"}
            </option>
          ))}
        </select>
      </label>
      {notice && <p role="alert">{notice}</p>}
      <Button disabled={busy || !ready} className="min-h-11" onClick={() => void perform(preview)}>
        Preview public version
      </Button>
    </div>
  );
}

export function PublicAccess({
  data,
  setSaving,
  saving,
}: {
  data: MiniAppDetails;
  setSaving: Saving;
  saving: boolean;
}) {
  const state = data.publicAccess;
  const { scope } = data.summary;
  const [sourceId, setSourceId] = useState("");
  if (!data.summary.canShare || !data.summary.canPublish || !data.active || !state?.enabled) {
    return <p className="text-sm">Public sharing is turned off for this installation.</p>;
  }
  const source = state.collections.find((c) => c.id === sourceId);
  return (
    <div className="grid min-w-0 gap-4">
      <PublicLinkControls scope={scope} state={state} setSaving={setSaving} />
      {state.collections.length ? (
        <label className="grid min-w-0 gap-1 text-sm">
          New public link
          <select
            value={sourceId}
            disabled={saving}
            className="min-h-11 min-w-0 rounded-md border bg-background px-3 text-base"
            onChange={(e) => setSourceId(e.currentTarget.value)}
          >
            <option value="">Choose a mode and collection</option>
            {state.collections.map((c) => (
              <option key={c.id} value={c.id}>
                {publicModes[c.mode]} · {c.label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="text-muted-foreground text-sm">This release has no eligible public fields.</p>
      )}
      {source && <Proposal key={source.id} source={source} scope={scope} setSaving={setSaving} />}
    </div>
  );
}
