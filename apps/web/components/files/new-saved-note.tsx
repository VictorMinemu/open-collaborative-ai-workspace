"use client";
import { CreateSavedFileRequest, SavedFile } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { FilePlus2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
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
import { fileKeys } from "@/lib/file-query-keys";
import { filesPath } from "@/lib/file-refs";
import { privateRequest } from "@/lib/private-actions";
import { useMe } from "@/lib/queries";

export function NewSavedNote({ agentId }: { agentId: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const qc = useQueryClient(),
    router = useRouter(),
    me = useMe({ enabled: false });
  const session = me.data?.sessionId;
  const active = useRef<AbortController | null>(null);
  const close = () => {
    active.current?.abort();
    active.current = null;
    setOpen(false);
    setBusy(false);
    setError("");
  };
  useEffect(() => {
    if (!session) return;
    return () => {
      active.current?.abort();
      active.current = null;
      setOpen(false);
      setBusy(false);
      setError("");
    };
  }, [session]);
  async function create(fields: FormData) {
    if (active.current || !session) return;
    const folder = String(fields.get("folder") ?? "").trim();
    const name = String(fields.get("name") ?? "").trim();
    const result = CreateSavedFileRequest.safeParse({
      kind: "new",
      name,
      folder: folder && !folder.endsWith("/") ? `${folder}/` : folder,
      content: fields.get("content"),
    });
    if (!result.success || !/\.(?:md|txt)$/iu.test(name)) {
      setError("Choose a valid .md or .txt file name and a relative Saved folder.");
      return;
    }
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    setError("");
    try {
      const file = await privateRequest("/api/v1/me/saved-files", SavedFile, {
        body: result.data,
        signal: request.signal,
      });
      if (request.signal.aborted) return;
      void qc.invalidateQueries({ queryKey: fileKeys.saved });
      close();
      router.push(filesPath(agentId, "saved", file.id));
    } catch (error) {
      if (request.signal.aborted) return;
      setError(
        isApiError(error, 422)
          ? "Remove any sensitive information before saving."
          : "Could not create this note. Check the name and available space.",
      );
      active.current = null;
      setBusy(false);
    }
  }
  const field = "min-h-11 rounded-lg border bg-background px-3 py-2 text-base sm:text-sm";
  return (
    <>
      <Button variant="ghost" size="sm" className="min-h-11 justify-start" onClick={() => setOpen(true)}>
        <FilePlus2 />
        New note
      </Button>
      {open && session ? (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) close();
          }}
        >
          <DialogContent className="max-h-[92dvh]">
            <DialogHeader>
              <DialogTitle>New note</DialogTitle>
              <DialogDescription>Only you can see this note until you share it.</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <form
                className="grid gap-4 text-sm"
                id="new-saved-note"
                onSubmit={(event) => {
                  event.preventDefault();
                  void create(new FormData(event.currentTarget));
                }}
              >
                <label className="grid gap-1">
                  File name
                  <input className={field} name="name" required defaultValue="Untitled.md" />
                </label>
                <label className="grid gap-1">
                  Saved folder (optional)
                  <input className={field} name="folder" placeholder="Notes/" />
                </label>
                <label className="grid gap-1">
                  Note
                  <textarea className={field} name="content" rows={6} />
                </label>
                {error ? <p role="alert">{error}</p> : null}
              </form>
            </DialogBody>
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" form="new-saved-note" disabled={busy}>
                Create note
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
