import {
  CONNECTOR_DIRECTORY,
  type ConnectorProposalSource,
  normalizeConnectorUrl,
  PROPOSAL_SENTENCES,
} from "@ocw/contracts";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { badRequest } from "../../lib/errors";
import {
  createMcpRegistryClient,
  type McpRegistryClient,
  redisMcpRegistryCache,
} from "../../lib/mcp-registry";
import { isMemberProposableUrl } from "../mcp";

/**
 * The trust labels of a member's proposal (orchestrator review of 07.26-15): the admin's review shows a `directory`
 * proposal as "Checked by OCW" and a `registry` one with its record's name, so a member's request may carry those labels
 * only when they are true of the proposed URL. The offer card (plan 28) sets them itself from its own find result; the
 * member route checks them here, before its transaction (the registry is an outbound call).
 */

/** The registry client the proposal route checks labels with: the find tool's construction (egress, Redis cache). */
export function proposalRegistryClient(core: Core): McpRegistryClient {
  const testHosts = core.env.OCW_EGRESS_TEST_HOSTS;
  const production = core.env.NODE_ENV === "production";
  return createMcpRegistryClient({
    egress: egressFor(core.env),
    cache: redisMcpRegistryCache(core.bus),
    baseUrl: core.env.mcpRegistryUrl,
    testHosts,
    remoteAllowed: (url) => isMemberProposableUrl(url, { production, testHosts }).ok,
  });
}

export interface ProposalLabels {
  url: string;
  source: ConnectorProposalSource;
  registryName?: string | undefined;
  registryVersion?: string | undefined;
  directoryId?: string | undefined;
}

const mismatch = () => badRequest(PROPOSAL_SENTENCES.source_mismatch, "source_mismatch");

/**
 * Checks a member's labels against the proposed URL's normalised key and answers the labels to store; 400
 * `source_mismatch` otherwise (nothing is stored):
 *
 * - a `directoryId` must name a curated MCP entry (`CONNECTOR_DIRECTORY`) whose URL has the same key;
 * - a `registryName` must name a record of the public registry (read through `registry`, so cached) whose remote has the
 *   same key. A registry that is off or cannot answer verifies nothing, so the label is refused. The stored version is
 *   the record's, never the request's.
 *
 * A `url` proposal carries no label (the contract refuses one), so it is never looked up.
 */
export async function verifyProposalLabels(
  registry: McpRegistryClient,
  labels: ProposalLabels,
): Promise<{ registryVersion: string | undefined }> {
  const key = normalizeConnectorUrl(labels.url.trim());
  if (labels.source === "url") return { registryVersion: undefined };
  if (key === null) throw mismatch();
  if (labels.directoryId !== undefined) {
    const entry = CONNECTOR_DIRECTORY.find((e) => e.id === labels.directoryId);
    if (entry?.kind !== "mcp" || normalizeConnectorUrl(entry.url) !== key) throw mismatch();
  } else if (labels.source === "directory") {
    throw mismatch();
  }
  if (labels.registryName === undefined) {
    if (labels.source === "registry") throw mismatch();
    return { registryVersion: undefined };
  }
  const found = await registry.search(labels.registryName);
  const record =
    found.state === "ok"
      ? found.records.find((r) => r.name === labels.registryName && r.url === key)
      : undefined;
  if (!record) throw mismatch();
  return { registryVersion: record.version };
}
