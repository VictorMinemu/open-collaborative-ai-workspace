"use client";
import {
  canonicalJson,
  type FileShareSelection,
  PUBLIC_FILE_LIMITS,
  type PublicFileDisclosure,
  type PublicFileLink,
  type PublicFileOffer,
  PublicFileSelection,
} from "@ocw/contracts";
import { Copy, Globe } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { reviewDate } from "@/lib/delegation-queries";
import {
  createPublicLink,
  ownerLinks,
  publicOffer,
  requestPublicReview,
  revokePublicLink,
} from "@/lib/public-file-queries";
import { useShareScope } from "@/lib/shared-visibility";

export type PublicTarget = { selection: FileShareSelection; offer: PublicFileOffer };
export function PublicLinkEntry({
  selection,
  onOpen,
}: {
  selection: FileShareSelection | null;
  onOpen: (target: PublicTarget) => void;
}) {
  const key = canonicalJson(selection);
  const [target, set] = useState<PublicTarget>();
  useEffect(() => {
    const current = PublicFileSelection.safeParse(JSON.parse(key));
    set(undefined);
    if (!current.success) return;
    const controller = new AbortController(),
      { signal } = controller;
    const timer = window.setTimeout(() => {
      void publicOffer(current.data, signal)
        .then((offer) => {
          if (!signal.aborted) set({ selection: current.data, offer });
        })
        .catch(() => {
          if (!signal.aborted) set(undefined);
        });
    }, 150);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [key]);
  if (!target || canonicalJson(target.selection) !== key) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
      <span className="text-muted-foreground">Outside this workspace</span>
      <Button variant="outline" className="min-h-11" onClick={() => onOpen(target)}>
        <Globe aria-hidden />
        Anyone with the link
      </Button>
    </div>
  );
}
export function PublicDisclosure({
  review,
  busy,
  onConfirm,
  onCancel,
}: {
  review: PublicFileDisclosure;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [checked, set] = useState(false);
  return (
    <fieldset className="grid min-w-0 gap-3" disabled={busy}>
      <p className="font-medium">
        Anyone with this link can download the selected files. They can keep a copy.
      </p>
      <p>
        Read only · Expires <time dateTime={review.expiresAt}>{reviewDate(review.expiresAt)}</time>
      </p>
      <ul
        aria-label="Files in this public link"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the frozen, scrollable list has no interactive descendants.
        tabIndex={0}
        className="max-h-52 divide-y overflow-y-auto rounded-md border px-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {review.items.map((row) => (
          <li key={row.id} className="grid gap-1 py-2">
            <bdi className="wrap-anywhere font-medium">
              {row.relativeFolder}
              {row.name}
            </bdi>
            <span className="text-muted-foreground text-xs">
              Version {row.version} · {row.bytes.toLocaleString()} bytes
            </span>
          </li>
        ))}
      </ul>
      <label className="flex min-h-11 items-start gap-2 py-2">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0"
          checked={checked}
          onChange={(e) => set(e.target.checked)}
        />
        I understand that anyone who gets this link can download these files.
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" className="max-lg:min-h-11" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={!checked} className="max-lg:min-h-11" onClick={onConfirm}>
          Create public link
        </Button>
      </div>
    </fieldset>
  );
}
export function PublicLinkList({
  links,
  busy,
  revoke,
}: {
  links: PublicFileLink[];
  busy: boolean;
  revoke: (linkId: string) => void;
}) {
  if (!links.length) return <p>No public links.</p>;
  return (
    <ul
      aria-label="Public link history"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable history of ended links has no controls.
      tabIndex={0}
      className="max-h-64 divide-y overflow-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {links.map((link) => (
        <li className="flex flex-wrap items-center justify-between gap-2 py-3" key={link.linkId}>
          <span className="grid gap-1">
            <span className="font-medium">
              {link.items} {link.items === 1 ? "file" : "files"} · {link.state}
            </span>
            <span className="text-muted-foreground text-xs">
              Created {reviewDate(link.createdAt)}
              <br />
              Expires {reviewDate(link.expiresAt)}
            </span>
          </span>
          {link.state === "active" || link.state === "changed" ? (
            <Button
              variant="outline"
              className="text-destructive max-lg:min-h-11"
              disabled={busy}
              onClick={() => revoke(link.linkId)}
            >
              Revoke link
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
export function PublicLinkAccess({
  expanded = false,
  onlyExisting = false,
  onRevoke,
  pending = false,
}: {
  expanded?: boolean;
  onlyExisting?: boolean;
  onRevoke?: (id: string) => void;
  pending?: boolean;
}) {
  const scope = useShareScope();
  const [list, set] = useState<{ key: string; links: PublicFileLink[] }>();
  const [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const check = useCallback(
    async (id?: string) => {
      if (!scope) return;
      controller.current?.abort();
      const active = new AbortController();
      controller.current = active;
      setBusy(true);
      setStatus("");
      try {
        if (id) await revokePublicLink(id, active.signal);
        const { links } = await ownerLinks(active.signal);
        if (!active.signal.aborted) {
          set({ key: scope, links });
          if (id) setStatus("Link revoked. Previously downloaded copies cannot be removed.");
        }
      } catch {
        if (!active.signal.aborted) {
          set(undefined);
          setStatus("Could not confirm current link status. Check again.");
        }
      } finally {
        if (!active.signal.aborted) setBusy(false);
      }
    },
    [scope],
  );
  useEffect(() => {
    void check();
    return () => controller.current?.abort();
  }, [check]);
  const links = list?.key === scope ? list?.links : undefined;
  if (!scope || (onlyExisting && !links?.length && !status)) return null;
  return (
    <details open={expanded || undefined} className="min-w-0 border-t pt-3">
      <summary className="cursor-pointer py-2 font-medium focus-visible:ring-2 max-lg:min-h-11">
        Your public links
      </summary>
      {status ? <p role="status">{status}</p> : null}
      {links ? (
        <PublicLinkList links={links} busy={pending || busy} revoke={onRevoke ?? ((id) => void check(id))} />
      ) : null}
      <Button variant="outline" className="min-h-11" disabled={pending || busy} onClick={() => void check()}>
        Check link status
      </Button>
    </details>
  );
}
const lost = "The selection or policy changed. Review the files again.";
const ambiguous =
  "The link may have been created. Check your public links and revoke it before starting a new review.";
export function PublicLinkReview({ target, onBack }: { target: PublicTarget; onBack: () => void }) {
  const { offer, selection } = target;
  const [hours, setHours] = useState(String(Math.min(offer.maxHours, PUBLIC_FILE_LIMITS.defaultHours)));
  const [review, setReview] = useState<PublicFileDisclosure>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<"ready" | "blocked" | "lost" | "issued">("ready");
  const [message, note] = useState("");
  const current = useRef<AbortController | null>(null),
    copy = useRef<Awaited<ReturnType<typeof createPublicLink>>["control"] | null>(null);
  const clear = useCallback(() => {
    current.current?.abort();
    current.current = null;
    copy.current?.clear();
    copy.current = null;
  }, []);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) {
        clear();
        setIssue("lost");
      }
    };
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", hide);
      clear();
    };
  }, [clear]);
  useEffect(() => {
    if (!review || busy || issue === "lost") return;
    const deadline = issue === "issued" ? review.expiresAt : review.receipt.expiresAt;
    const timeout = window.setTimeout(
      () => {
        clear();
        setIssue("blocked");
      },
      Math.max(0, Date.parse(deadline) - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [review, busy, issue, clear]);
  async function step() {
    if (busy || current.current || document.hidden || issue !== "ready") return;
    const active = new AbortController();
    current.current = active;
    const { signal } = active;
    setBusy(true);
    try {
      if (review) {
        const result = await createPublicLink(review, signal);
        if (signal.aborted || document.hidden) {
          result.control.clear();
          return;
        }
        copy.current = result.control;
        setIssue("issued");
      } else {
        const answer = await requestPublicReview(selection, offer, Number(hours), signal);
        if (!signal.aborted && canonicalJson(answer.request.selection) === canonicalJson(selection))
          setReview(answer);
        else if (!signal.aborted) setIssue("blocked");
      }
    } catch {
      if (!signal.aborted) setIssue(review ? "lost" : "blocked");
    } finally {
      if (!signal.aborted) {
        if (!copy.current) current.current = null;
        setBusy(false);
      }
    }
  }
  async function copyOnce() {
    const active = copy.current;
    if (!active || busy || document.hidden) return;
    setBusy(true);
    const ok = await active.copy((value) => navigator.clipboard.writeText(value));
    if (copy.current === active) {
      note(ok ? "Link copied." : "Could not copy. Try Copy link again while this dialog is open.");
      setBusy(false);
    }
  }
  const n = Number(hours);
  const back = () => {
    clear();
    onBack();
  };
  if (issue === "blocked" || issue === "lost")
    return (
      <div className="grid gap-3">
        <p role="alert">{issue === "lost" ? ambiguous : lost}</p>
        <PublicLinkAccess expanded />
        <Button variant="outline" className="max-lg:min-h-11" onClick={back}>
          Back to access
        </Button>
      </div>
    );
  if (issue === "issued")
    return (
      <div className="grid gap-3">
        <p className="font-medium">Public link created.</p>
        <p>Copy the link now. Closing this dialog or leaving the tab removes it from view.</p>
        <div className="flex flex-wrap gap-2">
          <Button className="max-lg:min-h-11" disabled={busy} onClick={() => void copyOnce()}>
            <Copy aria-hidden />
            Copy link
          </Button>
          <Button variant="outline" className="max-lg:min-h-11" onClick={back}>
            Done
          </Button>
        </div>
        {message ? <p role="status">{message}</p> : null}
        <PublicLinkAccess expanded />
      </div>
    );
  if (review)
    return <PublicDisclosure review={review} busy={busy} onCancel={back} onConfirm={() => void step()} />;
  return (
    <fieldset className="grid gap-4" disabled={busy}>
      <p>Anyone with this link can download the selected files. They can keep a copy.</p>
      <label htmlFor="share-link-hours" className="grid gap-2">
        Link lifetime in hours (1–{offer.maxHours})
        <Input
          id="share-link-hours"
          className="max-lg:min-h-11 max-md:text-base"
          type="number"
          value={hours}
          min={1}
          max={offer.maxHours}
          onChange={(e) => setHours(e.target.value)}
        />
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" className="max-lg:min-h-11" onClick={back}>
          Cancel
        </Button>
        <Button
          className="max-lg:min-h-11"
          disabled={!Number.isInteger(n) || n < 1 || n > offer.maxHours}
          onClick={() => void step()}
        >
          Review public link
        </Button>
      </div>
    </fieldset>
  );
}
