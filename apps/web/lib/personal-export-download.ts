"use client";
import {
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  PersonalExportReceipt,
  type PersonalExportStatus,
  workspaceViewerKey,
} from "@ocw/contracts";
import { getRuntimeConfig } from "./config";
import { privateRequest } from "./private-actions";
import { privateExportBase } from "./runtime-config";
import { workspaceFetch } from "./workspace-transfer";

export function privateFormAction(api: string, id: string) {
  const base = privateExportBase(api);
  if (!base) throw new Error("Unsupported download origin");
  return `${base}${Id.parse(id)}/download`;
}

/** Neither an API blob nor a navigation containing the receipt. The
 * browser takes ownership of the attachment. A hidden target keeps a
 * rejected form response out of the address bar and Profile page. */
function postArchive(action: string, receipt: string, signal: AbortSignal) {
  if (signal.aborted || document.hidden || !document.body || !globalThis.HTMLFormElement?.prototype.submit)
    throw new Error("Download unavailable");
  const form = document.createElement("form"),
    field = document.createElement("input");
  const target = document.createElement("iframe");
  target.name = `private-${crypto.randomUUID()}`;
  target.hidden = true;
  target.title = "Private download";
  target.setAttribute("sandbox", "allow-downloads");
  form.hidden = true;
  form.action = action;
  form.method = "post";
  form.enctype = "application/x-www-form-urlencoded";
  form.autocomplete = "off";
  form.target = target.name;
  field.type = "hidden";
  field.name = "receipt";
  field.autocomplete = "off";
  field.value = receipt;
  form.append(field);
  const remove = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", remove);
    window.removeEventListener("pagehide", remove);
    target.remove();
  };
  const timer = window.setTimeout(remove, 60_000);
  signal.addEventListener("abort", remove, { once: true });
  window.addEventListener("pagehide", remove, { once: true });
  try {
    signal.throwIfAborted();
    document.body.append(target, form);
    HTMLFormElement.prototype.submit.call(form);
  } catch {
    remove();
    throw new Error("Download unavailable");
  } finally {
    field.value = "";
    field.remove();
    form.remove();
  }
}
export async function requestDownload(id: string, signal: AbortSignal, submit = postArchive) {
  signal.throwIfAborted();
  const action = privateFormAction(getRuntimeConfig().apiUrl, id);
  const result = await privateRequest(`/api/v1/me/exports/${Id.parse(id)}/receipt`, PersonalExportReceipt, {
    body: {},
    signal,
  });
  signal.throwIfAborted();
  if (Date.parse(result.expiresAt) <= Date.now()) throw new Error("This download request expired");
  submit(action, result.receipt, signal);
}

export async function savePersonalCopy(
  ready: Extract<PersonalExportStatus, { status: "ready" }>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (ready.requiresOriginalSession || Date.parse(ready.expiresAt) <= Date.now())
    throw new Error("Copy unavailable");
  const { workspace, apiUrl } = getRuntimeConfig();
  if (!workspace) return requestDownload(ready.id, signal);
  if (!workspace.viewer || apiUrl !== INSTALLED_WORKSPACE_ORIGIN) throw new Error("Copy unavailable");
  const viewer = workspaceViewerKey(workspace.viewer);
  const saved = await workspaceFetch(`/api/v1/me/exports/${Id.parse(ready.id)}`, { signal }, undefined, {
    name: "personal-data.zip",
    expectedBytes: ready.bytes,
  });
  signal.throwIfAborted();
  if (
    saved.status !== 204 ||
    saved.body ||
    getRuntimeConfig().workspace !== workspace ||
    !workspace.viewer ||
    workspaceViewerKey(workspace.viewer) !== viewer
  )
    throw new Error("Copy unavailable");
}
