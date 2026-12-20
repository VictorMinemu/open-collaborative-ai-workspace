"use client";
import type { FileShareAccessRequest } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Ellipsis, Share2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AiChatMenu, AiChatMenuItem } from "@/components/ai-chat/ai-chat-header";
import { Button } from "@/components/ui/button";
import { folderTarget, inspectShare, shareFolders } from "@/lib/file-sharing-queries";
import { readLease, useShareScope } from "@/lib/shared-visibility";
import { ShareSelectionDialog } from "./share-selection-dialog";

/** A tree row knows a label only. Resolve a fresh, unambiguous Saved folder ID
 * from the owner's picker before letting a keyboard or pointer start a review. */
export function ShareFolder({
  name,
  path,
  open,
  onOpenChange,
}: {
  name: string;
  path: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const scope = useShareScope(),
    qc = useQueryClient();
  const trigger = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<{ key: string; target: FileShareAccessRequest | null }>();
  const [review, setReview] = useState<FileShareAccessRequest>();
  const key = open && scope ? JSON.stringify([scope, path]) : null;
  useEffect(() => {
    setTarget(undefined);
    if (!key) return;
    const { signal, release } = readLease(qc);
    const resolve = async () => {
      const folder = folderTarget((await shareFolders(signal)).folders, path);
      const target = folder && (await inspectShare(folder, signal));
      if (!signal.aborted) setTarget({ key, target });
    };
    void resolve().catch(() => {
      if (!signal.aborted) setTarget({ key, target: null });
    });
    return release;
  }, [qc, key, path]);
  const current = target?.key === key ? target.target : null;
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();
  return (
    <>
      <AiChatMenu
        title={name}
        open={open}
        onOpenChange={onOpenChange}
        align="end"
        testId="folder-action-surface"
        trigger={
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-xs"
            tabIndex={-1}
            className="size-6 text-muted-foreground max-lg:size-11"
            aria-label={`Actions for ${name}`}
            onClick={stop}
            onPointerDown={stop}
            onKeyDown={stop}
          >
            <Ellipsis />
          </Button>
        }
      >
        <AiChatMenuItem
          icon={<Share2 />}
          testId="folder-action-share"
          disabled={!current}
          description={
            current
              ? undefined
              : target
                ? "No eligible selection. Choose a smaller folder."
                : "Checking access…"
          }
          onSelect={() => {
            if (current) setReview(current);
          }}
        >
          Share
        </AiChatMenuItem>
      </AiChatMenu>
      {review ? (
        <ShareSelectionDialog target={review} returnFocus={trigger} onClose={() => setReview(undefined)} />
      ) : null}
    </>
  );
}
