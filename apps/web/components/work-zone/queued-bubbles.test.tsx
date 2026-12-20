import { STEER_FILES_NOTE, type WorkPrompt, type WorkSession } from "@ocw/contracts";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { QueuePanel } from "./queue-panel";
import {
  isWindowSteerShortcut,
  QueuedBubbles,
  QueuedBubbleView,
  QueuedListView,
  queuedActions,
} from "./queued-bubbles";
import { STEER_TOOLTIP } from "./steer";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/config", () => ({ useRuntimeConfig: () => ({ apiUrl: "" }) }));
vi.mock("@/lib/workzone-queries", () => ({
  useSteerPrompt: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
  useUpdatePrompt: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
}));

/**
 * 07.13.1.1.6 (D-01, D-07): every queued prompt is in the chat, with Steer, Edit and Remove under it. Static markup in
 * node (no DOM); clicks are proven on the hookless views, the mutations on `queuedActions`.
 */

const T0 = Date.parse("2026-12-04T10:00:00.000Z");
const SESSION = {
  id: "s1",
  status: "running",
  steerable: true,
  deviceName: "Laptop",
} as unknown as WorkSession;

const prompt = (id: string, over: Partial<WorkPrompt> = {}): WorkPrompt =>
  ({
    id,
    status: "queued",
    body: `Body of ${id}`,
    position: Number(id.replace(/\D/g, "")) || 0,
    createdAt: new Date(T0).toISOString(),
    dispatchedAt: null,
    completedAt: null,
    attachments: [],
    authorAgent: null,
    authorName: "Tina Timeline",
    authorUserId: "u1",
    proposedBy: null,
    tainted: false,
    steeredInto: null,
    ...over,
  }) as WorkPrompt;

const file = {
  id: "a1",
  filename: "notes.pdf",
  contentType: "application/pdf",
  size: 1200,
  isImage: false,
  previewUrl: null,
} as unknown as WorkPrompt["attachments"][number];

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const tagsOf = (html: string, id: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${id}"[^>]*>`, "g")) ?? [];

const from = (html: string, id: string) => {
  const at = html.indexOf(`data-testid="${id}"`);
  return at < 0 ? "" : html.slice(html.indexOf(">", at) + 1);
};

function find(node: ReactNode, match: (props: Record<string, unknown>) => boolean): ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, match);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (match(props)) return node;
  return find(props.children as ReactNode, match);
}

const byTestId = (id: string) => (p: Record<string, unknown>) => p["data-testid"] === id;

function call(element: ReactElement | null, handler: string, ...args: unknown[]) {
  const fn = (element?.props as Record<string, unknown> | undefined)?.[handler];
  if (typeof fn !== "function") throw new Error(`no ${handler} found`);
  fn(...args);
}

const view = (over: Partial<Parameters<typeof QueuedBubbleView>[0]> = {}) => ({
  prompt: prompt("q1"),
  position: 1,
  steer: "steer" as const,
  steerTooltip: STEER_TOOLTIP("⌘⇧Enter"),
  steerPending: false,
  editing: false,
  canEdit: true,
  canCancel: true,
  draft: "",
  onDraft: () => {},
  onStartEdit: () => {},
  onCancelEdit: () => {},
  onSave: () => {},
  onSteer: () => {},
  onRemove: () => {},
  ...over,
});

beforeEach(() => {
  vi.mocked(toast.error).mockReset();
});

describe("QueuedBubbles: the queue in the chat (D-01)", () => {
  const four = [prompt("q4"), prompt("q2"), prompt("q1"), prompt("q3")];

  it("shows three in queue order, then 'Show all 4 queued'", () => {
    const html = renderToStaticMarkup(<QueuedBubbles session={SESSION} prompts={four} canPrompt />);
    const bubbles = tagsOf(html, "timeline-queued");
    expect(bubbles).toHaveLength(3);
    expect(bubbles.map((t) => t.match(/data-prompt-id="([^"]+)"/)?.[1])).toEqual(["q1", "q2", "q3"]);
    expect(text(from(html, "timeline-show-all-queued"))).toMatch(/^Show all 4 queued/);
  });

  it("'Show all' shows the four, and its click asks for them", () => {
    const html = renderToStaticMarkup(
      <QueuedBubbles session={SESSION} prompts={four} canPrompt defaultShowAll />,
    );
    expect(tagsOf(html, "timeline-queued")).toHaveLength(4);
    expect(tagsOf(html, "timeline-show-all-queued")).toHaveLength(0);
    const onShowAll = vi.fn();
    const tree = QueuedListView({ count: 4, showAll: false, onShowAll, children: null });
    call(find(tree, byTestId("timeline-show-all-queued")), "onClick");
    expect(onShowAll).toHaveBeenCalledOnce();
  });

  it("hides actions without row grants and keeps other rows independently editable", () => {
    const prompts = [prompt("q1", { version: 2 }), prompt("q2", { version: 1 })];
    const s = { ...SESSION, queueRevision: 6 };
    const raw = renderToStaticMarkup(<QueuedBubbles session={s} prompts={prompts} canPrompt />);
    for (const action of ["timeline-edit", "timeline-remove", "timeline-steer"])
      expect(tagsOf(raw, action)).toHaveLength(0);
    const rights = {
      edit: true,
      cancel: false,
      steer: false,
      reorder: false,
      priority: false,
      runNext: false,
    };
    const html = renderToStaticMarkup(
      <QueuedBubbles
        session={s}
        prompts={prompts}
        canPrompt
        promptActions={{ q1: rights, q2: { ...rights, edit: false, cancel: true } }}
      />,
    );
    expect(tagsOf(html, "timeline-edit")).toHaveLength(1);
    expect(tagsOf(html, "timeline-remove")).toHaveLength(1);
    expect(tagsOf(html, "timeline-steer")).toHaveLength(0);
  });
  it("renders nothing without queued prompts (a steer on its way is never one)", () => {
    const steering = prompt("q1", { status: "dispatched", steeredInto: "p0" });
    expect(renderToStaticMarkup(<QueuedBubbles session={SESSION} prompts={[steering]} canPrompt />)).toBe("");
  });
});

describe("QueuedBubbleView (D-01, D-07)", () => {
  it("shows the author, the files, a dashed body and its place in the queue", () => {
    const html = renderToStaticMarkup(
      <QueuedBubbleView {...view({ prompt: prompt("q1", { attachments: [file] }), position: 2 })} />,
    );
    const [tag] = tagsOf(html, "timeline-queued");
    expect(tag).toContain('data-prompt-id="q1"');
    expect(text(html)).toContain("Tina Timeline");
    expect(tagsOf(html, "prompt-file")).toHaveLength(1);
    expect(html).toContain("border-dashed");
    expect(text(html)).toContain("Body of q1");
    expect(text(from(html, "timeline-queue-position"))).toMatch(/^#2 in queue/);
    expect(tagsOf(html, "timeline-queued-actions")).toHaveLength(1);
  });

  it("Steer reads 'Steer' with the shortcut's tooltip and calls onSteer", () => {
    const onSteer = vi.fn();
    const html = renderToStaticMarkup(<QueuedBubbleView {...view()} />);
    expect(text(from(html, "timeline-steer"))).toMatch(/^Steer /);
    const tree = QueuedBubbleView(view({ onSteer }));
    expect(find(tree, (p) => p.content === STEER_TOOLTIP("⌘⇧Enter"))).not.toBeNull();
    call(find(tree, byTestId("timeline-steer")), "onClick");
    expect(onSteer).toHaveBeenCalledOnce();
  });

  it("a prompt with files says they wait, without Steer; not steerable shows neither", () => {
    const files = renderToStaticMarkup(<QueuedBubbleView {...view({ steer: "files" })} />);
    expect(text(from(files, "timeline-steer-files"))).toMatch(new RegExp(`^${STEER_FILES_NOTE}`));
    expect(tagsOf(files, "timeline-steer")).toHaveLength(0);
    const hidden = renderToStaticMarkup(<QueuedBubbleView {...view({ steer: "hidden" })} />);
    expect(tagsOf(hidden, "timeline-steer")).toHaveLength(0);
    expect(tagsOf(hidden, "timeline-steer-files")).toHaveLength(0);
    expect(tagsOf(hidden, "timeline-edit")).toHaveLength(1);
    expect(tagsOf(hidden, "timeline-remove")).toHaveLength(1);
  });

  it("Edit opens the panel's form in place of the body; Save and Remove call back", () => {
    const onStartEdit = vi.fn();
    const onRemove = vi.fn();
    const closed = QueuedBubbleView(view({ onStartEdit, onRemove }));
    call(find(closed, byTestId("timeline-edit")), "onClick");
    call(find(closed, byTestId("timeline-remove")), "onClick");
    expect(onStartEdit).toHaveBeenCalledOnce();
    expect(onRemove).toHaveBeenCalledOnce();
    const html = renderToStaticMarkup(<QueuedBubbleView {...view({ editing: true, draft: "New text" })} />);
    expect(html).toContain('aria-label="Edit prompt"');
    expect(html).toContain("New text");
    expect(tagsOf(html, "timeline-queued-actions")).toHaveLength(0);
    const onSave = vi.fn();
    const open = QueuedBubbleView(view({ editing: true, draft: "  New text ", onSave }));
    call(
      find(open, (p) => "onSubmit" in p),
      "onSubmit",
      { preventDefault: () => {} },
    );
    expect(onSave).toHaveBeenCalledWith("New text");
  });

  it("every button of the row has a 44 px box below 1024 px", () => {
    const html = renderToStaticMarkup(<QueuedBubbleView {...view()} />);
    const buttons = from(html, "timeline-queued-actions").match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBe(3);
    for (const b of buttons) {
      expect(b).toContain("min-h-11");
      expect(b).toContain("min-w-11");
      expect(b).toContain("lg:min-h-0");
    }
  });
});

it("applies the same row controls and pin in the panel and bubbles", () => {
  const prompts = [prompt("q1", { version: 2 }), prompt("q2", { version: 1, runNext: true })];
  const session = { ...SESSION, queueRevision: 3 };
  const row = { edit: false, cancel: false, reorder: false, priority: false, runNext: false, steer: false };
  const props = {
    session,
    prompts,
    canPrompt: true,
    promptActions: { q1: { ...row, edit: true }, q2: { ...row, cancel: true, steer: true } },
  };
  const panel = renderToStaticMarkup(<QueuePanel {...props} />);
  const inline = renderToStaticMarkup(<QueuedBubbles {...props} />);
  expect(panel.indexOf("Body of q2")).toBeLessThan(panel.indexOf("Body of q1"));
  expect(inline.indexOf("Body of q2")).toBeLessThan(inline.indexOf("Body of q1"));
  expect(panel.match(/aria-label="Edit"/g)).toHaveLength(1);
  expect(panel.match(/aria-label="Remove"/g)).toHaveLength(1);
  expect(panel).not.toContain("Move up");
  expect(panel).not.toContain('draggable="true"');
  expect(tagsOf(panel, "steer-prompt")).toHaveLength(1);
  expect(tagsOf(inline, "timeline-steer")).toHaveLength(1);
  expect(
    tagsOf(renderToStaticMarkup(<QueuedBubbles {...props} canPrompt={false} />), "timeline-steer"),
  ).toHaveLength(0);
});

describe("queuedActions: the Queue panel's mutations and toasts", () => {
  const target = { id: "q1", expectedQueueRevision: 5, expectedVersion: 2 };
  const keyed = { ...target, operationId: expect.any(String) };
  const mutations = () => {
    const steer = { mutate: vi.fn() };
    const update = { mutate: vi.fn() };
    return { steer, update, actions: queuedActions({ steer, update }) };
  };

  it("Steer sends the id; Edit the body; Remove cancels", () => {
    const { steer, update, actions } = mutations();
    actions.steer(target);
    expect(steer.mutate.mock.calls[0]?.[0]).toEqual(keyed);
    actions.edit(target, "New");
    expect(update.mutate.mock.calls[0]?.[0]).toEqual({ ...keyed, body: "New" });
    actions.remove(target);
    expect(update.mutate.mock.calls[1]?.[0]).toEqual({ ...keyed, status: "cancelled" });
    expect(update.mutate.mock.calls[0]?.[0].operationId).not.toBe(
      update.mutate.mock.calls[1]?.[0].operationId,
    );
  });

  it("a steer refused as not_running or prompt_not_queued is silent; any other refusal toasts the API's sentence", () => {
    const { steer, actions } = mutations();
    actions.steer(target);
    const { onError } = steer.mutate.mock.calls[0]?.[1] ?? { onError: () => {} };
    onError(new ApiRequestError(409, "not_running", "The turn ended"));
    onError(new ApiRequestError(409, "prompt_not_queued", "Not queued"));
    expect(toast.error).not.toHaveBeenCalled();
    onError(new ApiRequestError(409, "steer_unsupported", "This device cannot steer"));
    expect(toast.error).toHaveBeenCalledWith("This device cannot steer");
  });
});

describe("isWindowSteerShortcut (D-01)", () => {
  const key = (over: Record<string, unknown> = {}) =>
    ({
      key: "Enter",
      shiftKey: true,
      metaKey: true,
      ctrlKey: false,
      defaultPrevented: false,
      isComposing: false,
      target: { tagName: "DIV", isContentEditable: false },
      ...over,
    }) as unknown as KeyboardEvent;

  it("⌘ or Ctrl + Shift + Enter outside an editable field", () => {
    expect(isWindowSteerShortcut(key())).toBe(true);
    expect(isWindowSteerShortcut(key({ metaKey: false, ctrlKey: true }))).toBe(true);
  });

  it("never inside an input, a textarea or contenteditable, nor when handled already", () => {
    expect(isWindowSteerShortcut(key({ target: { tagName: "TEXTAREA" } }))).toBe(false);
    expect(isWindowSteerShortcut(key({ target: { tagName: "INPUT" } }))).toBe(false);
    expect(isWindowSteerShortcut(key({ target: { tagName: "SELECT" } }))).toBe(false);
    expect(isWindowSteerShortcut(key({ repeat: true }))).toBe(false);
    expect(isWindowSteerShortcut(key({ target: { tagName: "DIV", isContentEditable: true } }))).toBe(false);
    expect(isWindowSteerShortcut(key({ defaultPrevented: true }))).toBe(false);
    expect(isWindowSteerShortcut(key({ shiftKey: false }))).toBe(false);
    expect(isWindowSteerShortcut(key({ metaKey: false }))).toBe(false);
  });

  it("review IN-03: never while focus is in a dialog or a modal is open over the session", () => {
    const inside = { tagName: "BUTTON", closest: (s: string) => (s.includes("dialog") ? {} : null) };
    const outside = { tagName: "BUTTON", closest: () => null };
    expect(isWindowSteerShortcut(key({ target: inside }))).toBe(false);
    expect(isWindowSteerShortcut(key({ target: outside }))).toBe(true);
    vi.stubGlobal("document", { querySelector: (s: string) => (s.includes("aria-modal") ? {} : null) });
    try {
      expect(isWindowSteerShortcut(key({ target: outside }))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Independent inline queue decisions", () => {
  const session = { ...SESSION, queueRevision: 3 };
  const grants = { edit: false, cancel: false, reorder: false, priority: true, runNext: false, steer: false };
  it("shows the same pin and priority without borrowing another row’s controls", () => {
    const prompts = [
      prompt("q1", { version: 2, priority: "normal" }),
      prompt("q2", { version: 2, priority: "low", runNext: true }),
    ];
    const html = renderToStaticMarkup(
      <QueuedBubbles
        session={session}
        prompts={prompts}
        canPrompt
        promptActions={{ q1: grants, q2: { ...grants, priority: false, runNext: true } }}
      />,
    );
    expect(tagsOf(html, "timeline-priority")).toHaveLength(1);
    expect(tagsOf(html, "timeline-run-next")).toHaveLength(1);
    expect(html).toContain("Runs next");
    expect(html).toContain("Low priority");
    expect(html).toContain("Normal priority");
    expect(html).toContain("Priority for prompt 2 by Tina Timeline");
    expect(tagsOf(html, "timeline-edit")).toHaveLength(0);
  });
  it("keeps a draft open pending an actual save acknowledgment", () => {
    const onSave = vi.fn();
    const onCancelEdit = vi.fn();
    const editor = QueuedBubbleView(view({ editing: true, draft: "First draft", onSave, onCancelEdit }));
    call(
      find(editor, (p) => "onSubmit" in p),
      "onSubmit",
      { preventDefault: () => {} },
    );
    expect(onSave).toHaveBeenCalledWith("First draft");
    expect(onCancelEdit).not.toHaveBeenCalled();
  });
});

it("explains files on both surfaces when steering is granted for the session but denied on the row", () => {
  const props = {
    prompts: [prompt("files", { version: 1, attachments: [file] })],
    session: { ...SESSION, queueRevision: 2 },
    canPrompt: true,
    promptActions: {
      files: { edit: true, cancel: true, reorder: false, priority: false, runNext: false, steer: false },
    },
  };
  for (const html of [
    renderToStaticMarkup(<QueuePanel {...props} />),
    renderToStaticMarkup(<QueuedBubbles {...props} />),
  ]) {
    expect(text(html)).toContain(STEER_FILES_NOTE);
    expect(tagsOf(html, "timeline-steer")).toHaveLength(0);
    expect(tagsOf(html, "steer-prompt")).toHaveLength(0);
  }
});

it("sends just one granted action with the original versions and a distinct identity per intent", () => {
  const update = { mutate: vi.fn() };
  const actions = queuedActions({ update, steer: { mutate: vi.fn() } });
  const target = { id: "p", expectedQueueRevision: 14, expectedVersion: 3 };
  actions.priority(target, "low");
  actions.pin(target, true);
  actions.pin(target, false);
  actions.move(target, 2);
  expect(update.mutate.mock.calls.map(([request]) => request)).toEqual(
    [{ priority: "low" }, { runNext: true }, { runNext: false }, { index: 2 }].map((verb) => ({
      ...target,
      ...verb,
      operationId: expect.any(String),
    })),
  );
  expect(new Set(update.mutate.mock.calls.map(([request]) => request.operationId)).size).toBe(4);
});

describe("queued host files", () => {
  const name = "docs/Design 文.md";
  const image = {
    ...file,
    id: "i",
    filename: "slide.png",
    isImage: true,
    contentType: "image/png",
    previewUrl: "/preview/ready",
  };
  const reference = {
    checkoutGeneration: "5e42940d-48d8-4eb5-8e54-af72b23d8d18",
    files: [{ path: name, expiresAt: "2050-01-01T00:00:00.000Z" }],
  };
  const current = prompt("q1", {
    version: 1,
    hostFileRefs: reference,
    attachments: [image, file],
    tainted: true,
  });
  it("preserves the queue and inline thumbnails, author, taint, and references in separate elements", () => {
    const props = {
      prompts: [current],
      session: { ...SESSION, queueRevision: 3 },
      canPrompt: true,
      promptActions: {
        q1: { edit: true, cancel: true, reorder: false, priority: false, runNext: false, steer: false },
      },
    };
    for (const html of [
      renderToStaticMarkup(<QueuedBubbles {...props} />),
      renderToStaticMarkup(<QueuePanel {...props} />),
    ]) {
      expect(tagsOf(html, "prompt-file-reference")).toHaveLength(1);
      expect(tagsOf(html, "prompt-thumb")).toHaveLength(1);
      expect(tagsOf(html, "prompt-file")).toHaveLength(1);
      expect(text(html)).toContain("Tina Timeline");
      expect(text(html)).toMatch(/Outside content/iu);
      expect(text(html)).toContain(name);
      expect(text(html)).toContain(STEER_FILES_NOTE);
      expect(tagsOf(html, "timeline-steer")).toHaveLength(0);
      expect(tagsOf(html, "steer-prompt")).toHaveLength(0);
    }
  });
  it("shows the current reference outside an editor on conflict and saves only a new body", () => {
    const onSave = vi.fn();
    const props = view({
      prompt: current,
      editing: true,
      draft: "Review this",
      onSave,
      steer: "files",
      canShowReferences: true,
    });
    const html = renderToStaticMarkup(<QueuedBubbleView {...props} conflict />);
    expect(tagsOf(html, "prompt-file-reference")).toHaveLength(1);
    expect(html).toContain("Retry edit");
    expect(html).toMatch(/<textarea[^>]*>Review this<\/textarea>/u);
    const tree = QueuedBubbleView(props);
    call(
      find(tree, (p) => "onSubmit" in p),
      "onSubmit",
      { preventDefault: vi.fn() },
    );
    expect(onSave.mock.calls).toEqual([["Review this"]]);
    const denied = renderToStaticMarkup(
      <QueuedBubbleView {...props} canShowReferences={false} prompt={{ ...current, attachments: [] }} />,
    );
    expect(denied).not.toMatch(/prompt-file-reference|prompt-thumb|slide\.png|Design|Checkout references/u);
  });
});
