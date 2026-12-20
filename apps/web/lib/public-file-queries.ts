"use client";
import {
  type FileShareSelection,
  Ok,
  PublicFileConfirmation,
  PublicFileDisclosure,
  PublicFileIssued,
  PublicFileLinks,
  PublicFileOffer,
  PublicFilePolicy,
  PublicFilePolicyChange,
  PublicFileRequest,
  PublicFileRevoke,
  PublicFileSelection,
  privateAction,
  publicFileChoices,
} from "@ocw/contracts";
import type { PrivateChange } from "@/components/keychain/private-confirmation";
import { privateRequest } from "./private-actions";

const base = "/api/v1/files/public";
export const publicPolicy = (signal: AbortSignal) =>
  privateRequest(`${base}/policy`, PublicFilePolicy, { method: "GET", signal });
export async function policyChange(
  organizationId: string,
  policy: PublicFilePolicy,
  maxHours: number,
): Promise<PrivateChange> {
  const { revision, origin } = policy;
  if (!policy.configured || !origin) throw new Error("Public links are unavailable.");
  const body = PublicFilePolicyChange.parse({ enabled: true, revision, maxHours });
  const action = await privateAction(
    "public_files.policy",
    organizationId,
    revision,
    publicFileChoices(origin, maxHours),
  );
  return {
    action,
    summary: `Anyone with a reviewed link to your organization's eligible Saved files can download them from ${origin} for up to ${maxHours} hours. Existing links will stop working.`,
    async apply(proof, signal) {
      await privateRequest(`${base}/policy`, PublicFilePolicy, { method: "PUT", body, signal, proof });
    },
  };
}
export const disablePolicy = (revision: number, signal: AbortSignal) =>
  privateRequest(`${base}/policy`, PublicFilePolicy, {
    method: "PUT",
    body: { enabled: false, revision },
    signal,
  });
export const publicOffer = (selection: FileShareSelection, signal: AbortSignal) =>
  privateRequest(`${base}/offer`, PublicFileOffer, { body: PublicFileSelection.parse(selection), signal });
export const requestPublicReview = (
  selection: FileShareSelection,
  offer: PublicFileOffer,
  hours: number,
  signal: AbortSignal,
) =>
  privateRequest(`${base}/preview`, PublicFileDisclosure, {
    body: PublicFileRequest.parse({ policyRevision: offer.policyRevision, hours, selection }),
    signal,
  });
export const ownerLinks = (signal: AbortSignal) =>
  privateRequest(`${base}/links`, PublicFileLinks, { method: "GET", signal });
export const revokePublicLink = (linkId: string, signal: AbortSignal) =>
  privateRequest(`${base}/revoke`, Ok, { body: PublicFileRevoke.parse({ linkId }), signal });

/** Only the local gesture can project a URL. Never put the secret in JSX,
 * accessibility labels, a data attribute, a cache, history or a toast. */
export function copyControl(value: PublicFileIssued) {
  let url = `${value.origin}/shared-file#${value.token}`;
  const expires = Date.parse(value.link.expiresAt);
  function clear() {
    url = "";
  }
  async function copy(write: (url: string) => Promise<void>) {
    if (!url || Date.now() >= expires) {
      clear();
      return false;
    }
    try {
      await write(url);
      return !!url;
    } catch {
      return false;
    }
  }
  return { copy, clear };
}
export async function createPublicLink(review: PublicFileDisclosure, signal: AbortSignal) {
  const { receiptId, commitment } = review.receipt;
  const body = PublicFileConfirmation.parse({ ...review.request, receiptId, commitment, allowAnyone: true });
  const once = await privateRequest(`${base}/issue`, PublicFileIssued, { body, signal });
  signal.throwIfAborted();
  if (
    once.link.state !== "active" ||
    once.link.expiresAt !== review.expiresAt ||
    once.link.items !== review.items.length
  )
    throw new Error("Check the current link status.");
  const control = copyControl(once);
  signal.addEventListener("abort", control.clear, { once: true });
  return { control, link: once.link };
}
