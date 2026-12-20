import { type AgentCard, isAgentCardRoute } from "@ocw/contracts";

/**
 * Pure Agent Card helpers (06-15, AGENT-04, P-11). Realtime events carry a card without the viewer's fields
 * (`following`, `viewerCan`, P-04); REST snapshots and the single-card read carry them. These keep the viewer's fields
 * across live updates and never offer `decide` on a decided card, whatever a cache still says.
 */

type ViewerCan = NonNullable<AgentCard["viewerCan"]>;

/** `viewerCan` without `decide` once the card is decided (the server refuses a second decision anyway). */
function capable(card: Pick<AgentCard, "decision">, viewerCan: ViewerCan | undefined): ViewerCan | undefined {
  if (!viewerCan) return undefined;
  return card.decision ? viewerCan.filter((c) => c !== "decide") : viewerCan;
}

/**
 * 07.19-19 (D-39, PD-23): an `hr` step card's `canMark` is a viewer field too (filled per viewer by REST, false on
 * realtime events), so a live update without viewer fields keeps the cached one. The server re-decides every mark.
 */
function hrWithViewer(next: AgentCard, prev: AgentCard | undefined): Pick<AgentCard, "hr"> {
  if (!next.hr || !prev?.hr) return {};
  return { hr: { ...next.hr, canMark: prev.hr.canMark } };
}

export function isMiniAppCard(kind: AgentCard["kind"]): kind is "mini_app_draft" | "mini_app" {
  return kind === "mini_app_draft" || kind === "mini_app";
}

/** A single-card response is a transient authorization result. Never attach it to history. */
export function withoutAppView(card: AgentCard): AgentCard {
  if (!card.miniApp && !card.miniAppDraft) return card;
  const { miniApp: _app, miniAppDraft: _draft, ...neutral } = card;
  return neutral;
}

/** `next` (from an update) over `prev` (cached): the update's content, the cached viewer fields when it has none. */
export function mergeCard(prev: AgentCard | undefined, next: AgentCard): AgentCard {
  const own = next.viewerCan !== undefined;
  const viewerCan = capable(next, own ? next.viewerCan : prev?.viewerCan);
  const following = own ? next.following : prev?.following;
  const { viewerCan: _v, following: _f, ...content } = withoutAppView(next);
  return {
    ...content,
    ...(own ? {} : hrWithViewer(next, prev)),
    ...(following !== undefined ? { following } : {}),
    ...(viewerCan !== undefined ? { viewerCan } : {}),
  };
}

const at = (c: AgentCard) => Date.parse(c.updatedAt) || 0;

/**
 * The card to show: the newer content of the conversation's copy (`fromList`) and the viewer's own read or last
 * action (`fromViewer`, e.g. a decision response that beat its realtime event), with the viewer's fields from
 * `fromViewer` when there is one. At the same version the viewer's read wins: it is at least as fresh, and it carries
 * what a live event may lack (a platform-owned card is announced before the server links its approval, 07.2-17).
 */
export function shownCard(fromList: AgentCard, fromViewer: AgentCard | undefined): AgentCard {
  if (!fromViewer || isMiniAppCard(fromList.kind)) return mergeCard(undefined, fromList);
  const newer =
    at(fromViewer) > at(fromList) ||
    (at(fromViewer) === at(fromList) && fromViewer.version >= fromList.version)
      ? fromViewer
      : fromList;
  return mergeCard(fromViewer, {
    ...newer,
    // A live list copy (no viewer fields) carries no viewer `canMark`: the viewer's read keeps it (07.19-19).
    ...(newer.viewerCan === undefined ? hrWithViewer(newer, fromViewer) : {}),
    following: fromViewer.following ?? fromList.following ?? false,
    viewerCan: fromViewer.viewerCan ?? fromList.viewerCan ?? [],
  });
}

/** The Open target, only when it is an internal app route (the client re-checks `AgentCardRoute`). */
export function openTargetOf(card: Pick<AgentCard, "actions">): string | null {
  const open = card.actions.find((a) => a.kind === "open");
  return open?.kind === "open" && isAgentCardRoute(open.target) ? open.target : null;
}
