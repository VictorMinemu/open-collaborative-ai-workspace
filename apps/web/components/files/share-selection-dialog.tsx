"use client";
import {
  canonicalJson,
  type FileAccessPath,
  type FileShareAccess,
  type FileShareAccessRequest,
  type FileShareChoices,
  type FileShareRequest,
  type FileShareReview,
} from "@ocw/contracts";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { isApiError } from "@/lib/api";
import {
  confirmShare,
  fileAccess,
  previewShare,
  reduceShare,
  residualAccess,
  reviewMatchesSource,
  type ShareSource,
  shareChoices,
  shareSource,
} from "@/lib/file-sharing-queries";
import { revokePublicLink } from "@/lib/public-file-queries";
import { useMe } from "@/lib/queries";
import { useShareScope } from "@/lib/shared-visibility";
import { PublicLinkAccess, PublicLinkReview, type PublicTarget } from "./public-link-review";
import { ShareAccess } from "./share-access";
import { ReviewedAccess, ShareEditor } from "./share-editor";

type Props = {
  target: FileShareAccessRequest;
  onClose: () => void;
  returnFocus?: RefObject<HTMLElement | null>;
};
type Data = {
  choices: FileShareChoices;
  access: FileShareAccess;
  source: ShareSource | null;
  limit: boolean;
};
type Stage = "loading" | "edit" | "stale" | "failed" | "unavailable";
const stale = "The file or audience changed. Review access again.";

export function ShareSelectionDialog(props: Props) {
  const me = useMe({ enabled: false });
  const session = me.isError ? null : me.data?.sessionId;
  const initial = useRef(session);
  const current = session && initial.current === session;
  useEffect(() => {
    if (!current) props.onClose();
  }, [current, props.onClose]);
  return current ? <ShareForm {...props} key={canonicalJson(props.target)} /> : null;
}
function ShareForm({ target, onClose, returnFocus }: Props) {
  const scope = useShareScope();
  const [stage, setStage] = useState<Stage>("loading");
  const [data, setData] = useState<Data>();
  const [review, setReview] = useState<FileShareReview>();
  const [publicTarget, setPublic] = useState<PublicTarget>();
  const [messages, setMessages] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const submit = useRef(false);
  const [opened] = useState(target);
  const previous = useRef(scope);
  const load = useCallback(
    async (note: string[] = [], after?: { before: FileShareAccess; id: string }) => {
      controller.current?.abort();
      const next = new AbortController();
      controller.current = next;
      const { signal } = next;
      setStage("loading");
      setPublic(undefined);
      setData(undefined);
      setReview(undefined);
      setMessages([]);
      try {
        const access = await fileAccess(opened, signal);
        let source: ShareSource | null = null,
          limit = false;
        try {
          source = await shareSource(opened, signal);
        } catch (error) {
          limit = isApiError(error, 409);
          if (!limit && (!isApiError(error, 404) || !access.grants.length)) throw error;
        }
        const choices = source ? await shareChoices(signal) : { people: [], teams: [], channels: [] };
        if (signal.aborted) return;
        setData({ access, source, limit, choices });
        const result = after ? residualAccess(after.before, access, after.id) : note;
        setMessages(result.length ? result : note);
        setStage("edit");
      } catch (error) {
        if (!signal.aborted)
          setStage(isApiError(error, 404) || isApiError(error, 403) ? "unavailable" : "failed");
      } finally {
        if (!signal.aborted) {
          setBusy(false);
          submit.current = false;
        }
      }
    },
    [opened],
  );
  useEffect(() => {
    void load();
    return () => controller.current?.abort();
  }, [load]);
  const changed = useCallback(() => {
    if (submit.current) return;
    controller.current?.abort();
    setBusy(false);
    setPublic(undefined);
    setReview(undefined);
    setData(undefined);
    setMessages([]);
    setStage("stale");
  }, []);
  useEffect(() => {
    if (previous.current !== scope) {
      previous.current = scope;
      changed();
    }
  }, [changed, scope]);
  useEffect(() => {
    if (!review) return;
    const timer = window.setTimeout(changed, Math.max(0, Date.parse(review.receipt.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [review, changed]);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) changed();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("offline", changed);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("offline", changed);
    };
  }, [changed]);

  async function perform(
    change:
      | { kind: "revokeLink"; linkId: string }
      | { kind: "preview"; request: FileShareRequest }
      | { kind: "confirm"; review: FileShareReview }
      | { kind: "reduce"; action: "revoke" | "narrow"; grant: FileAccessPath },
  ) {
    if (!data || busy || submit.current || !scope || previous.current !== scope) return;
    if (change.kind === "confirm" && Date.parse(change.review.receipt.expiresAt) <= Date.now()) {
      changed();
      return;
    }
    const { signal } = controller.current ?? {};
    if (!signal || signal.aborted) return;
    submit.current = true;
    setBusy(true);
    setMessages([]);
    try {
      if (change.kind === "preview") {
        const answer = await previewShare(change.request, signal);
        if (signal.aborted) return;
        if (
          canonicalJson(answer.request) !== canonicalJson(change.request) ||
          !reviewMatchesSource(data.source, answer) ||
          previous.current !== scope ||
          Date.parse(answer.receipt.expiresAt) <= Date.now()
        ) {
          setStage("stale");
          setData(undefined);
        } else setReview(answer);
      } else if (change.kind === "confirm") {
        await confirmShare(change.review, signal);
        if (!signal.aborted) await load(["Access shared."]);
      } else if (change.kind === "revokeLink") {
        await revokePublicLink(change.linkId, signal);
        if (!signal.aborted) await load(["Link revoked. Previously downloaded copies cannot be removed."]);
      } else {
        const { grantId, revision } = change.grant;
        await reduceShare({ grantId, revision }, change.action, signal);
        if (!signal.aborted)
          await load(
            [change.action === "narrow" ? "Changed to viewer." : "Access removed."],
            change.action === "revoke" ? { before: data.access, id: grantId } : undefined,
          );
      }
    } catch (error) {
      if (signal.aborted) return;
      setReview(undefined);
      setData(undefined);
      setStage(
        isApiError(error, 409)
          ? "stale"
          : isApiError(error, 404) || isApiError(error, 403)
            ? "unavailable"
            : "failed",
      );
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        submit.current = false;
      }
    }
  }

  const close = () => {
    controller.current?.abort();
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        data-testid="share-selection"
        className="max-h-[94dvh] sm:max-w-[610px] max-lg:[&>button[aria-label=Close]]:size-11"
        finalFocus={returnFocus}
      >
        <DialogHeader>
          <DialogTitle>
            {publicTarget ? "Anyone with the link" : review ? "Review access" : "Share"}
          </DialogTitle>
          <DialogDescription>
            {publicTarget
              ? "Create a read-only link outside the workspace."
              : "Choose who can open this selection in the workspace."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="grid min-w-0 gap-4 text-sm">
          {stage === "loading" ? <p role="status">Checking current access…</p> : null}
          {stage === "failed" || stage === "stale" || stage === "unavailable" ? (
            <div role="alert">
              <p>
                {stage === "stale"
                  ? stale
                  : stage === "unavailable"
                    ? "This selection is unavailable."
                    : "Could not confirm the current access. Check it before making another change."}
              </p>
              {stage !== "unavailable" ? (
                <Button className="mt-3 max-lg:min-h-11" variant="outline" onClick={() => void load()}>
                  {stage === "stale" ? "Review again" : "Check access"}
                </Button>
              ) : null}
            </div>
          ) : null}
          {messages.length ? (
            <div role="status" className="grid gap-1 rounded-lg bg-muted p-3">
              {[...new Set(messages)].map((message) => (
                <p key={message}>{message}</p>
              ))}
            </div>
          ) : null}
          {data && stage === "edit" ? (
            <>
              {review && data.source ? (
                <ReviewedAccess
                  source={data.source}
                  review={review}
                  busy={busy}
                  onBack={() => setReview(undefined)}
                  onConfirm={() => void perform({ kind: "confirm", review })}
                />
              ) : null}
              {publicTarget ? (
                <PublicLinkReview target={publicTarget} onBack={() => setPublic(undefined)} />
              ) : null}
              <div hidden={!!review || !!publicTarget} className="space-y-4">
                {data.source ? (
                  <ShareEditor
                    source={data.source}
                    target={opened}
                    choices={data.choices}
                    busy={busy}
                    onPublic={setPublic}
                    onReview={(request) => void perform({ kind: "preview", request })}
                  />
                ) : (
                  <p>
                    {data.limit
                      ? "Choose a smaller folder to review."
                      : "This source can no longer be shared."}
                  </p>
                )}
                <ShareAccess
                  access={data.access}
                  busy={busy}
                  onAction={(grant, action) => void perform({ kind: "reduce", grant, action })}
                />
                {!review && !publicTarget ? (
                  <PublicLinkAccess
                    onlyExisting
                    pending={busy}
                    onRevoke={(linkId) => void perform({ kind: "revokeLink", linkId })}
                  />
                ) : null}
              </div>
            </>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" className="min-h-11" onClick={close}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
