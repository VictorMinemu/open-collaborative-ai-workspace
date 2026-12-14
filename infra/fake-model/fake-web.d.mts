import type { IncomingMessage, ServerResponse } from "node:http";

type ProviderId =
  | "wikipedia"
  | "openalex"
  | "arxiv"
  | "crossref"
  | "pubmed"
  | "github"
  | "stackexchange"
  | "hackernews"
  | "npm"
  | "boe"
  | "nominatim"
  | "searxng"
  | "duckduckgo"
  | "github_raw"
  | "x_oembed"
  | "wayback";
export interface FakeWeb {
  origin: string;
  /** Alias of origin, without a trailing slash. */
  url: string;
  port: number;
  origins: Record<ProviderId, string>;
  page(name: string): string;
  requests: Array<{ method: string; path: string }>;
  close(): Promise<void>;
}

export function startFakeWeb(): Promise<FakeWeb>;
export function handleFakeWeb(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
