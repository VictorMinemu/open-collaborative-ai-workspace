"use client";

import { FolderCloseRequest, type FolderSessionStatus, Ok } from "@ocw/contracts";
import { type Ref, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";

type Choice = FolderCloseRequest["action"];
type Send = (url: string, body: FolderCloseRequest) => Promise<unknown>;
export async function closeFolderSession(
  status: FolderSessionStatus,
  action: Choice,
  send: Send = (url, body) => api.post(url, { body, schema: Ok }),
) {
  const { preparationId, generation, sessionId } = status;
  const body = FolderCloseRequest.parse({ generation, sessionId, action });
  Ok.parse(await send("/api/v1/local-folders/sessions/" + preparationId + "/close", body));
}
type Options = {
  status: FolderSessionStatus;
  archive?: boolean;
  pending: boolean;
  discarding: boolean;
  onDiscarding: (decision: boolean) => void;
  onChoice: (action: Choice) => void;
  onCancel: () => void;
  cancelRef?: Ref<HTMLButtonElement>;
};
export function FolderCloseChoices({
  status,
  archive,
  pending,
  discarding,
  onDiscarding,
  onChoice,
  onCancel,
  cancelRef,
}: Options) {
  const cancelling = status.phase === "preparing" && !status.dispatchedAt;
  const discarded = status.disposition === "discarded";
  return (
    <div className="grid gap-3 text-sm">
      {discarding ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
          Stop generation {status.generation} and discard its changes? Work that has not been returned will be
          lost.
          {archive ? " This session will also be archived." : null}
        </p>
      ) : (
        <p>
          {cancelling
            ? "Cancel this transfer before the server starts. Your files stay on this computer."
            : discarded
              ? "Discard is confirmed. The folder stays locked until the server verifies it has stopped."
              : "Stop in the composer interrupts the current turn only. Ending server work cancels queued prompts. Return changes to review them on the original computer."}
          {archive ? " Your choice will also archive this session." : null}
        </p>
      )}
      {pending ? <p role="status">Waiting for the server…</p> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          ref={cancelRef}
          type="button"
          className="min-h-11"
          variant="outline"
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </Button>
        {discarding ? (
          <Button
            type="button"
            className="min-h-11"
            variant="destructive"
            disabled={pending}
            onClick={() => onChoice("discard")}
          >
            Confirm discard
          </Button>
        ) : (
          <>
            {!discarded && !cancelling ? (
              <Button
                type="button"
                className="min-h-11 text-destructive"
                variant="outline"
                disabled={pending}
                onClick={() => onDiscarding(true)}
              >
                Stop and discard
              </Button>
            ) : null}
            <Button
              type="button"
              className="min-h-11"
              disabled={pending}
              onClick={() => onChoice(discarded ? "discard" : "return")}
            >
              {cancelling
                ? "Cancel transfer"
                : discarded
                  ? archive
                    ? "Archive session"
                    : "Retry status"
                  : "Return changes"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

export function FolderCloseControl({
  status,
  refresh,
  archive,
  onArchived,
  initialDiscard = false,
  close,
  cancelRef,
  archiving,
}: {
  status: FolderSessionStatus;
  refresh: () => Promise<unknown>;
  archive?: boolean;
  onArchived?: () => void;
  initialDiscard?: boolean;
  close: () => void;
  cancelRef?: Ref<HTMLButtonElement>;
  archiving?: boolean;
}) {
  const [discarding, setDiscarding] = useState(initialDiscard);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState(false);
  const running = useRef(false);
  async function choose(action: Choice) {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setProblem(false);
    try {
      await closeFolderSession(status, action);
      await refresh();
      if (archive) onArchived?.();
      else close();
    } catch {
      setProblem(true);
    } finally {
      running.current = false;
      setPending(false);
    }
  }
  return (
    <>
      {problem ? (
        <p role="alert" className="text-destructive text-sm">
          The server could not confirm this request. Check the folder status and try again.
        </p>
      ) : null}
      <FolderCloseChoices
        status={status}
        archive={archive}
        cancelRef={cancelRef}
        pending={pending || !!archiving}
        discarding={discarding}
        onDiscarding={setDiscarding}
        onCancel={close}
        onChoice={choose}
      />
    </>
  );
}

export function FolderStopDialog({
  status,
  refresh,
  initialDiscard,
  close,
}: {
  status: FolderSessionStatus;
  refresh: () => Promise<unknown>;
  initialDiscard: boolean;
  close: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        initialFocus={cancelRef}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[560px]"
        data-testid="folder-stop-dialog"
      >
        <DialogHeader>
          <DialogTitle>End server work?</DialogTitle>
          <DialogDescription>
            The original folder stays locked until the server verifies it has stopped.
          </DialogDescription>
        </DialogHeader>
        <FolderCloseControl
          cancelRef={cancelRef}
          status={status}
          refresh={refresh}
          initialDiscard={initialDiscard}
          close={close}
        />
      </DialogContent>
    </Dialog>
  );
}
