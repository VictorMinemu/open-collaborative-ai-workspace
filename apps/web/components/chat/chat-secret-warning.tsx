"use client";

import { ShieldAlert } from "lucide-react";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";

/** Keep the draft and matched ranges in the editor. This warning never receives text. */
export function ChatSecretWarning({ onEdit, onRemove }: { onEdit: () => void; onRemove: () => void }) {
  return (
    <div
      data-testid="chat-secret-warning"
      role="alert"
      className="mb-2 flex gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
    >
      <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />
      <div className="min-w-0">
        <p className="font-medium">This message may contain a secret</p>
        <p className="mt-0.5 text-muted-foreground">
          Remove the sensitive text before sending. You can save credentials in Keychain.
        </p>
        <div className="mt-2 flex flex-wrap gap-1">
          <Button
            type="button"
            size="sm"
            className="max-sm:min-h-11 max-sm:h-auto max-sm:whitespace-normal"
            variant="outline"
            onClick={onEdit}
          >
            Edit message
          </Button>
          <Button
            type="button"
            size="sm"
            className="max-sm:min-h-11 max-sm:h-auto max-sm:whitespace-normal"
            variant="outline"
            onClick={onRemove}
          >
            Remove detected text
          </Button>
          <Link
            href="/settings/keychain"
            className={buttonVariants({
              size: "sm",
              variant: "ghost",
              className: "max-sm:min-h-11 max-sm:h-auto max-sm:whitespace-normal",
            })}
          >
            Open Keychain
          </Link>
        </div>
      </div>
    </div>
  );
}
