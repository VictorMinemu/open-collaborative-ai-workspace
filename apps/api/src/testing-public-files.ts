import {
  type FileShareSelection,
  PublicFileDisclosure,
  type PublicFileExchange,
  PublicFileIssued,
  PublicFileList,
  PublicFilePolicy,
  type PublicFilePolicyChange,
  PublicFileRequest,
  privateAction,
  type SavedFile,
} from "@ocw/contracts";
import type { TestClient } from "./testing";
import { privateChange } from "./testing-delegation";
import { sharingFixture } from "./testing-sharing";
import { ok } from "./testing-tool-approvals";

export const publicSite = "http://files-public.localhost:6890";
export const publicBase = "/api/v1/files/public";
export const policyPath = `${publicBase}/policy`;
export const publicFixture = () => sharingFixture({ OCW_PUBLIC_FILE_ORIGIN: publicSite });
type Fixture = ReturnType<ReturnType<typeof publicFixture>>;
export const policy = async (f: Fixture) =>
  PublicFilePolicy.parse(await ok(f.victor.request("GET", policyPath)));
export async function policyProof(f: Fixture, change: Extract<PublicFilePolicyChange, { enabled: true }>) {
  return privateChange(
    f.victor,
    await privateAction("public_files.policy", f.orgA, change.revision, {
      enabled: true,
      origin: publicSite,
      maxHours: change.maxHours,
      audience: "anyone",
      scope: "authored_saved",
    }),
  );
}
export async function enableLinks(f: Fixture, maxHours = 24) {
  const change = { enabled: true, revision: (await policy(f)).revision, maxHours } as const;
  return PublicFilePolicy.parse(
    await ok(f.victor.request("PUT", policyPath, change, await policyProof(f, change))),
  );
}
export const singlePublic = (file: SavedFile) =>
  ({ kind: "file", ref: { root: "saved", savedFileId: file.id }, version: file.version }) as const;
export async function publicReview(
  owner: TestClient,
  selection: FileShareSelection,
  policyRevision: number,
  hours = 24,
) {
  const request = PublicFileRequest.parse({ selection, policyRevision, hours });
  const review = PublicFileDisclosure.parse(
    await ok(owner.request("POST", `${publicBase}/preview`, request)),
  );
  const {
    receipt: { receiptId, commitment },
  } = review;
  const confirmation = { ...request, receiptId, commitment, allowAnyone: true };
  const issue = (who = owner, change: Record<string, unknown> = {}) =>
    who.request("POST", `${publicBase}/issue`, { ...confirmation, ...change });
  return { review, confirmation, issue };
}
export async function issueLink(f: Fixture, file: SavedFile, revision: number, hours = 24) {
  const { issue } = await publicReview(f.sam, singlePublic(file), revision, hours);
  return PublicFileIssued.parse(await ok(issue()));
}
export const exchange = (
  f: Fixture,
  payload: PublicFileExchange | Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  f.stack.built.app.inject({
    method: "POST",
    url: "/shared-file/exchange",
    headers: {
      host: new URL(publicSite).host,
      origin: publicSite,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...headers,
    },
    payload,
  });
export async function publicList(f: Fixture, token: string) {
  const response = await exchange(f, { action: "list", token });
  if (response.statusCode !== 200) throw new Error(`File list unavailable (${response.statusCode})`);
  return PublicFileList.parse(response.json());
}
