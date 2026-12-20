"use client";
import {
  ApiError,
  CONVERT_LIMITS,
  DocumentPreviewPending,
  MediaUrlAnswer,
  TableDocument,
  TableTextAnswer,
  type ViewerKind,
} from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { Download, FileSpreadsheet, Loader2 } from "lucide-react";
import dynamic from "next/dynamic";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiRequestError, api, isApiError } from "@/lib/api";
import { getRuntimeConfig } from "@/lib/config";
import type { ViewerLocator } from "@/lib/file-actions";
import { fileRefOf } from "@/lib/file-sources";
import { useInstalledObjectUrl, workspaceFetch } from "@/lib/workspace-transfer";
import { DocumentBody } from "./document-body";
import { AudioBody, VideoBody } from "./media-body";
import { DelimitedBody, TableBody } from "./table-body";

const PdfViewer = dynamic(() => import("./pdf-viewer"), { ssr: false });

export function filePreviewPath(kind: string, locator: ViewerLocator) {
  const ref =
    locator.root === "shared" ? locator.sharedRef : locator.root === "skill" ? null : fileRefOf(locator);
  return ref ? "/api/v1/files/" + kind + "?ref=" + encodeURIComponent(JSON.stringify(ref)) : null;
}

async function documentResult(path: string, signal: AbortSignal) {
  const response = await workspaceFetch(getRuntimeConfig().apiUrl + path, {
    credentials: "include",
    signal,
    cache: "no-store",
  });
  if (response.status === 202) {
    DocumentPreviewPending.parse(await response.json());
    return null;
  }
  if (!response.ok) {
    const result = ApiError.safeParse(await response.json().catch(() => null));
    throw new ApiRequestError(
      response.status,
      result.success ? result.data.error.code : "failed",
      "Couldn't read the preview.",
    );
  }
  if (!response.headers.get("content-type")?.startsWith("application/pdf"))
    throw new Error("Invalid preview");
  const pdf = await response.arrayBuffer();
  if (pdf.byteLength > CONVERT_LIMITS.output)
    throw new ApiRequestError(413, "too_large", "Document preview too large");
  return pdf;
}

interface Props {
  kind: Extract<ViewerKind, "video" | "audio" | "table" | "document"> | "prefix";
  locator: ViewerLocator;
  name: string;
  onDownload: () => void;
}

async function preview(kind: Props["kind"], path: string, signal: AbortSignal) {
  if (kind === "document") return { kind, pdf: await documentResult(path, signal) } as const;
  if (kind === "prefix")
    return { kind, text: await api.get(path, { schema: TableTextAnswer, signal }) } as const;
  if (kind === "table")
    return { kind, document: await api.get(path, { schema: TableDocument, signal }) } as const;
  return { kind, media: await api.get(path, { schema: MediaUrlAnswer, signal }) } as const;
}

/** The signed URL and decoded document live only as long as this viewer. The API rechecks every document poll. */
export function ServerPreview({ kind, locator, name, onDownload }: Props) {
  const family = kind === "video" || kind === "audio" ? "media" : kind === "prefix" ? "table/text" : kind;
  const path = filePreviewPath(family, locator);
  const query = useQuery({
    queryKey:
      locator.root === "shared"
        ? ["files", "shared", locator.scope, "preview", kind, path]
        : ["file-preview", kind, path],
    enabled: !!path,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => preview(kind, path!, signal),
    refetchInterval: ({ state }) =>
      state.status === "success" && state.data?.kind === "document" && !state.data.pdf ? 1200 : false,
  });
  const retry = () => void query.refetch();
  const result = query.data;
  const media = useInstalledObjectUrl(result?.media?.url);
  const code = isApiError(query.error) ? query.error.code : "failed";
  if (!path || query.isError || media.failed) {
    if (kind === "document" || code === "unavailable" || code === "rate_limited")
      return <DocumentBody status={code} name={name} onDownload={onDownload} onRetry={retry} />;
    const text =
      family === "media"
        ? "Couldn't load this file."
        : code === "busy"
          ? "The server is busy reading other spreadsheets. Try again in a moment."
          : code === "too_large"
            ? "This spreadsheet is too large to preview."
            : code === "not_xlsx"
              ? "This spreadsheet is protected with a password or damaged, so it can't be shown."
              : "Couldn't read this spreadsheet.";
    return (
      <div className="m-auto grid max-w-md justify-items-center gap-3 px-4 text-center">
        <FileSpreadsheet className="size-6 text-muted-foreground" />
        <p className="text-[13px]">{text}</p>
        <div className="flex gap-2">
          {path && code !== "too_large" && code !== "not_xlsx" ? (
            <Button variant="outline" size="sm" onClick={retry}>
              Try again
            </Button>
          ) : null}
          <Button
            data-testid="table-download"
            variant="outline"
            size="sm"
            className="max-lg:min-h-11"
            onClick={onDownload}
          >
            <Download />
            Download
          </Button>
        </div>
      </div>
    );
  }
  if (kind === "document") {
    const pdf = result?.kind === "document" ? result.pdf : null;
    return (
      <DocumentBody status={pdf ? "ready" : "converting"} name={name} onDownload={onDownload}>
        {pdf ? (
          <PdfViewer
            name={name}
            load={async () => pdf.slice(0)}
            sizeLimit={CONVERT_LIMITS.output}
            size={pdf.byteLength}
            onDownload={onDownload}
          />
        ) : null}
      </DocumentBody>
    );
  }
  if (!result || (result.media && !media.url))
    return (
      <div
        aria-busy
        data-testid={family === "media" ? "media-loading" : "table-loading"}
        className="grid gap-2 p-4"
      >
        <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <Loader2 className="size-3 motion-safe:animate-spin" />
          {family === "media" ? "Loading…" : "Reading the spreadsheet…"}
        </p>
        {["a", "b", "c", "d", "e", "f", "g", "h"].map((key) => (
          <Skeleton key={key} className="h-8" />
        ))}
      </div>
    );
  if (result.kind === "table")
    return <TableBody document={result.document} name={name} source="book" onDownload={onDownload} />;
  if (result.kind === "prefix")
    return (
      <DelimitedBody
        text={result.text.text}
        name={name}
        partial={result.text.partial}
        source={false}
        onDownload={onDownload}
      />
    );
  if (result.kind === "document") return null;
  const Body = result.kind === "audio" ? AudioBody : VideoBody;
  const signed = media.url!;
  const url = signed.startsWith("/api/v1/files/media/stream?") ? getRuntimeConfig().apiUrl + signed : signed;
  return (
    <Body
      key={url}
      name={name}
      url={url}
      onDownload={onDownload}
      onExpired={() => {
        if (Date.now() < Date.parse(result.media.expiresAt) || query.isFetching) return false;
        retry();
        return true;
      }}
    />
  );
}
