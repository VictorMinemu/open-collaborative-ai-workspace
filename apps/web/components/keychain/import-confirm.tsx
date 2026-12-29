"use client";
import type { KeyImportResult } from "@ocw/contracts";
import { dateTimeText } from "@/lib/clock";
import type { ActiveKeyImport } from "@/lib/key-import";
import type { PrivateChange } from "./private-confirmation";

export async function reviewImport(
  job: ActiveKeyImport,
  ids: string[],
  done: (result: KeyImportResult) => void,
  failed: () => void,
): Promise<PrivateChange> {
  const choice = await job.selection(ids);
  const count = choice.count === 1 ? "1 entry" : `${choice.count} entries`;
  return {
    action: choice.action,
    summary: `Import ${count} into Personal saved sign-ins. These sign-ins expire ${dateTimeText(new Date(choice.expiresAt))}. Agents receive no automatic access.`,
    onError: () => {
      job.cancel();
      failed();
    },
    apply: async (proof, signal) => {
      done(await choice.apply(proof, signal));
    },
  };
}
