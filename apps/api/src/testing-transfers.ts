import {
  TransferChoices,
  type TransferDestination,
  type TransferPreviewRequest,
  TransferReview,
  type TransferSource,
} from "@ocw/contracts";
import { ownDelegationBot } from "./testing-delegation";
import { type Fixture, ok } from "./testing-tool-approvals";
export const transferApi = "/api/v1/transfers";
export const inviteText = "Please check the stock totals for this month.";
export const sourceOf = (conversationId: string) => ({ kind: "conversation" as const, conversationId });
export const transferChoices = async (f: Fixture, source: TransferSource) =>
  TransferChoices.parse(await ok(f.sam.request("POST", `${transferApi}/choices`, { source })));
export async function privateTransferSource(f: Fixture) {
  const owner = await ownDelegationBot(f, f.sam);
  const { id } = await ok(
    f.sam.request("POST", `/api/v1/conversations/${owner.dmId}/messages`, {
      body: "Keep the milestone on Friday.",
    }),
  );
  const source = sourceOf(owner.dmId);
  const draft = (
    destination: TransferDestination = { kind: "invite", userId: f.luisId },
  ): TransferPreviewRequest => ({ source, destination, text: inviteText, excerpts: [], references: [] });
  return { ...owner, source, id: id as string, draft };
}
export async function reviewTransfer(f: Fixture, body: TransferPreviewRequest) {
  const preview = TransferReview.parse(await ok(f.sam.request("POST", `${transferApi}/preview`, body)));
  const { receiptId, commitment } = preview.receipt;
  return { preview, confirm: { ...body, receiptId, commitment }, cancel: { receiptId, commitment } };
}
export async function readyTeam(f: Fixture) {
  await f.su.query(
    "update app.agents set status='ready' where id=$1 and organization_id=$2 and scope='team'",
    [f.keeperId, f.orgA],
  );
}
