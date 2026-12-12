import { CreateSkillRuleRequest, ShareSkillRequest, type SkillFinding } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArchiveDialog } from "./archive-dialog";
import { DeleteSkillDialog, deleteBlockedReason } from "./delete-skill-dialog";
import { MarkSkillReviewedDialog } from "./mark-skill-reviewed-dialog";
import { PublishDialog, type PublishDialogProps } from "./publish-dialog";
import { RequireDialog, type RequireDialogProps } from "./require-dialog";
import {
  ShareDialog,
  type ShareDialogProps,
  type ShareStagingState,
  shareStagingReducer,
} from "./share-dialog";
import { StopRequiringDialog } from "./stop-requiring-dialog";

/**
 * 07.27-23 Task 2 (D-09, D-12, D-18, D-19, D-26, D-27; UI-SPEC § 2.7, § 2.8, § 4.1, § 5.1, § 6.1, § 6.2; U-12, U-13,
 * U-28): the dialogs that change what runs, rendered to static markup in node. Dialogs and selects render in place;
 * `Button`, `Input` and every `Select` trigger are recorded with their props by test id (a trigger with its `Select`'s
 * props as `root`), so a test runs what pressing or choosing runs. Staging and choices that change after a render go
 * through the exported reducer and the controlled props. Focus moves and the real press are the e2e's.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>[]>(),
  dialogs: [] as Record<string, unknown>[],
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId !== "string") return;
  h.controls.set(testId, [...(h.controls.get(testId) ?? []), props]);
};
const control = (testId: string, index = 0): Recorded => {
  const found = h.controls.get(testId)?.[index];
  if (!found) throw new Error(`no control ${testId}[${index}]`);
  return found;
};
const render = (node: Parameters<typeof renderToStaticMarkup>[0]) => {
  h.controls.clear();
  h.dialogs = [];
  return renderToStaticMarkup(node);
};
const press = (testId: string, index = 0) => (control(testId, index).onClick as () => void)();
/** Markup without React's text separators, for sentences built from several text nodes. */
const text = (html: string) => html.replace(/<!-- -->/g, "");

vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/input")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      record(props as Recorded);
      return createElement(actual.Input, props);
    },
  };
});
vi.mock("@/components/ui/select", async () => {
  const { createContext, createElement, useContext } = await import("react");
  const Root = createContext<Record<string, unknown>>({});
  return {
    Select: (p: Record<string, unknown> & { children: ReactNode }) =>
      createElement(Root.Provider, { value: p }, p.children),
    SelectTrigger: (p: Record<string, unknown>) => {
      const root = useContext(Root);
      record({ ...p, root });
      return createElement(
        "button",
        {
          type: "button",
          "data-testid": p["data-testid"],
          "aria-label": p["aria-label"],
          "data-value": String(root.value ?? ""),
          disabled: !!(p.disabled || root.disabled),
        },
        String(root.value ?? ""),
      );
    },
    SelectContent: ({ children }: { children: ReactNode }) =>
      createElement("div", { "data-select-content": "" }, children),
    SelectItem: ({ children, value, disabled }: { children: ReactNode; value: string; disabled?: boolean }) =>
      createElement(
        "div",
        { role: "option", "data-value": value, "aria-disabled": disabled ? "true" : undefined },
        children,
      ),
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) => {
      h.dialogs.push(p);
      return createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children);
    },
  };
});

beforeEach(() => {
  h.controls.clear();
  h.dialogs = [];
});

const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const MIA = { kind: "user" as const, id: id(1), name: "Mia Torres" };
const SALES = { kind: "unit" as const, id: id(2), name: "Sales", memberCount: 12 };
const FINANCE = id(3);
const SUPPORT = id(4);

const search = (over: Partial<ShareDialogProps["search"]> = {}): ShareDialogProps["search"] => ({
  q: "",
  onQuery: vi.fn(),
  results: [],
  searching: false,
  ...over,
});

const share = (over: Partial<ShareDialogProps> = {}) =>
  render(
    <ShareDialog
      open
      title="Supplier emails"
      flagged={false}
      grantCount={0}
      search={search()}
      pending={false}
      onShare={vi.fn()}
      onMarkReviewed={vi.fn()}
      onOpenChange={vi.fn()}
      {...over}
    />,
  );

describe("ShareDialog", () => {
  it("Share stages people and teams and sends on Share", () => {
    const empty: ShareStagingState = { rows: [], level: "use" };
    let s = shareStagingReducer(empty, { type: "stage", grantee: MIA });
    s = shareStagingReducer(s, { type: "pickLevel", level: "edit" });
    s = shareStagingReducer(s, { type: "stage", grantee: SALES });
    expect(s.rows.map((r) => [r.kind, r.id, r.level])).toEqual([
      ["user", MIA.id, "use"],
      ["unit", SALES.id, "edit"],
    ]);
    expect(shareStagingReducer(s, { type: "stage", grantee: MIA }).rows).toHaveLength(2);
    expect(
      shareStagingReducer(s, { type: "unstage", kind: "user", id: MIA.id }).rows.map((r) => r.id),
    ).toEqual([SALES.id]);
    expect(
      shareStagingReducer(s, { type: "level", kind: "unit", id: SALES.id, level: "use" }).rows[1]?.level,
    ).toBe("use");
    expect(shareStagingReducer(s, { type: "reset" })).toEqual({ rows: [], level: "use" });

    // Nothing staged: the title, the intro and a disabled Share.
    const html = share();
    expect(html).toContain('data-testid="skill-share-dialog"');
    expect(html).toContain("Share “Supplier emails”");
    expect(html).toContain(
      "Each person gets an offer to install it in their agents, Work Zone sessions and AI chats. People in a team you add get it too.",
    );
    expect(html).toContain('data-testid="skill-share-picker"');
    expect(html).toContain("Add people or teams…");
    expect(control("skill-share-confirm").disabled).toBe(true);

    // Two staged rows: Share sends them once, as the contract's grants; nothing was sent before.
    const onShare = vi.fn();
    const dispatch = vi.fn();
    const staged = share({
      staging: { state: s, dispatch },
      onShare,
      grantCount: 3,
      sharedRows: <li>Luis Pérez</li>,
    });
    expect(onShare).not.toHaveBeenCalled();
    expect(text(staged)).toContain("Sales · 12 people");
    expect(staged).toContain("Mia Torres");
    expect(text(staged)).toMatch(/Already shared · 3 of 50/);
    expect(staged).toContain("Luis Pérez");
    expect(staged.indexOf("Already shared")).toBeLessThan(staged.indexOf("Luis Pérez"));
    expect(control("skill-share-confirm").disabled).toBeFalsy();
    press("skill-share-confirm");
    expect(onShare).toHaveBeenCalledTimes(1);
    const grants = onShare.mock.calls[0]?.[0];
    expect(grants).toEqual([
      { kind: "user", id: MIA.id, level: "use" },
      { kind: "unit", id: SALES.id, level: "edit" },
    ]);
    expect(ShareSkillRequest.parse({ grants })).toEqual({ grants });
    // Removing a staged row goes through the reducer.
    press("skill-share-unstage", 0);
    expect(dispatch).toHaveBeenCalledWith({ type: "unstage", kind: "user", id: MIA.id });

    // Search results: people and teams, already staged ones left out.
    const found = share({
      staging: { state: s, dispatch },
      search: search({
        q: "a",
        results: [
          { kind: "user", id: id(9), name: "Ana García" },
          { kind: "unit", id: id(8), name: "Marketing", memberCount: 1 },
          MIA,
        ],
      }),
    });
    expect(found).toContain('role="listbox"');
    expect(found).toContain("Ana García");
    expect(text(found)).toContain("Marketing · 1 person");
    expect(found.match(/data-kind="(user|unit)"/g)).toHaveLength(2);

    // A flagged version: the picker is replaced by the U-28 sentence and Mark as reviewed.
    const onMarkReviewed = vi.fn();
    const flagged = share({ flagged: true, onMarkReviewed });
    expect(flagged).not.toContain('data-testid="skill-share-picker"');
    expect(flagged).toContain("Mark this version as reviewed before sharing it.");
    press("skill-share-mark-reviewed");
    expect(onMarkReviewed).toHaveBeenCalledTimes(1);
    expect(control("skill-share-confirm").disabled).toBe(true);

    // The cap.
    const full = share({ grantCount: 50 });
    expect(full).toContain("You can share a skill with up to 50 people and teams.");
    expect(control("skill-share-input").disabled).toBe(true);

    // An error from the container.
    expect(share({ error: "Couldn't share the skill. Try again." })).toContain(
      "Couldn&#x27;t share the skill. Try again.",
    );
  });
});

const requireDialog = (over: Partial<RequireDialogProps> = {}) =>
  render(
    <RequireDialog
      open
      title="Brand voice"
      mode="create"
      targets={{
        company: false,
        units: [
          { id: SALES.id, name: "Sales", kind: "team" },
          { id: FINANCE, name: "Finance", kind: "department", disabledReason: "unreadable" },
          { id: SUPPORT, name: "Support", kind: "team" },
        ],
      }}
      stableVersion={{ seq: 4, version: "1.3.0" }}
      impact={{ state: "ready", count: 42, unitName: "Sales" }}
      flagged={false}
      pending={false}
      onTarget={vi.fn()}
      onConfirm={vi.fn()}
      onOpenChange={vi.fn()}
      {...over}
    />,
  );

describe("RequireDialog and StopRequiringDialog", () => {
  it("Require shows the live impact count and always confirms", () => {
    const onTarget = vi.fn();
    const onConfirm = vi.fn();
    const html = requireDialog({ onTarget, onConfirm });
    expect(html).toContain('data-testid="skill-require-dialog"');
    expect(html).toContain("Require “Brand voice”");
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Who it&#x27;s required for"');
    expect(html).not.toContain("The whole company");
    expect(html).toContain("A team you lead");
    expect(html).toContain("Finance");
    expect(html).toContain("Not everyone in Finance can read it.");
    expect(html).toMatch(/data-value="[^"]+"[^>]*aria-disabled="true"[^>]*>.*Finance/);
    expect(html).toContain("It&#x27;s installed for 42 people in Sales. They can&#x27;t remove it.");
    expect(html).toMatch(/role="status"[^>]*>[^<]*It&#x27;s installed for 42 people/);
    expect(html).toContain("Follow stable");
    expect(html).toMatch(/Keep <span class="font-mono">1\.3\.0<\/span>/);

    // Choosing a unit asks for the count only; nothing is sent until Require it.
    const unit = control("skill-require-unit");
    expect((unit.root as Recorded).value).toBe(SALES.id);
    ((unit.root as Recorded).onValueChange as (v: string) => void)(SUPPORT);
    expect(onTarget).toHaveBeenCalledWith({ kind: "unit", unitId: SUPPORT });
    // A unit outside the skill's audience can't be chosen.
    ((unit.root as Recorded).onValueChange as (v: string) => void)(FINANCE);
    expect(onTarget).not.toHaveBeenCalledWith({ kind: "unit", unitId: FINANCE });
    expect(onConfirm).not.toHaveBeenCalled();
    press("skill-require-confirm");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const sent = onConfirm.mock.calls[0]?.[0];
    expect(sent).toEqual({ target: { kind: "unit", unitId: SALES.id }, version: "stable" });
    expect(CreateSkillRuleRequest.parse(sent)).toEqual(sent);

    // The company, for admins.
    const company = requireDialog({
      targets: { company: true, units: [] },
      impact: { state: "ready", count: 57, unitName: null },
    });
    expect(company).toContain("The whole company");
    expect(company).toContain(
      "It&#x27;s installed for everyone in the company (57 people). They can&#x27;t remove it.",
    );
    const companyConfirm = vi.fn();
    requireDialog({ targets: { company: true, units: [] }, onConfirm: companyConfirm });
    press("skill-require-confirm");
    expect(companyConfirm).toHaveBeenCalledWith({ target: { kind: "org" }, version: "stable" });

    // While the count loads, Require it waits.
    requireDialog({ impact: { state: "loading" } });
    expect(control("skill-require-confirm").disabled).toBe(true);

    // Refusals: the cap, a flagged version, not allowed.
    expect(requireDialog({ refusal: { code: "skill_mandatory_cap", unitName: "Sales" } })).toContain(
      "Some people in Sales already have 15 required skills. Stop requiring another skill first.",
    );
    const flagged = requireDialog({ flagged: true });
    expect(flagged).toContain("Mark this version as reviewed before requiring it.");
    expect(control("skill-require-confirm").disabled).toBe(true);
    expect(requireDialog({ refusal: { code: "not_allowed" } })).toContain(
      "You can require skills only for teams you lead.",
    );

    // Edit: the unit is fixed and the version kept.
    const edit = vi.fn();
    const editHtml = requireDialog({
      mode: "edit",
      initial: { target: { kind: "unit", unitId: SALES.id }, version: 4 },
      onConfirm: edit,
    });
    expect(editHtml).toContain("Change who it&#x27;s required for");
    expect(editHtml).not.toContain('data-testid="skill-require-unit"');
    expect(editHtml).toContain("Sales");
    press("skill-require-confirm");
    expect(edit).toHaveBeenCalledWith({ target: { kind: "unit", unitId: SALES.id }, version: 4 });
  });

  it("Stop requiring says people who installed it themselves keep it", () => {
    const onConfirm = vi.fn();
    const html = render(
      <StopRequiringDialog
        open
        title="Brand voice"
        unitName="Sales"
        onConfirm={onConfirm}
        onOpenChange={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="skill-stop-require-dialog"');
    expect(html).toContain("Stop requiring “Brand voice” for Sales?");
    expect(html).toContain(
      "People who installed it themselves keep it. Everyone else stops using it from their next turn.",
    );
    expect(h.dialogs.at(-1)?.initialFocus).toBeTruthy();
    press("skill-stop-require-confirm");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(
      render(
        <StopRequiringDialog
          open
          title="Brand voice"
          unitName={null}
          onConfirm={vi.fn()}
          onOpenChange={vi.fn()}
        />,
      ),
    ).toContain("Stop requiring “Brand voice” for the company?");
  });
});

const warnings: SkillFinding[] = [
  { code: "network_call", severity: "warn", path: "scripts/send.sh", line: 7, count: 1 },
  { code: "long_line", severity: "warn", path: "references/tone.md", line: 40, count: 2 },
];

const publish = (over: Partial<PublishDialogProps> = {}) =>
  render(
    <PublishDialog
      open
      mode="publish"
      title="Supplier emails"
      version="1.3.0"
      targets={{ units: [{ id: SALES.id, name: "Sales", kind: "team" }], projects: [], company: true }}
      checks={{ blocking: 0, warnings, outside: false }}
      reviewers={{ count: 3, selfOnly: false }}
      pending={false}
      onSend={vi.fn()}
      onOpenChange={vi.fn()}
      {...over}
    />,
  );

describe("PublishDialog", () => {
  it("Publish lists checks and the reviewer line; outside content blocks it with the U-28 sentence", () => {
    const onSend = vi.fn();
    const onTarget = vi.fn();
    const html = publish({ onSend, onTarget });
    expect(html).toContain('data-testid="skill-publish-dialog"');
    expect(html).toContain("Publish “Supplier emails”");
    expect(html).toContain("Members can install it there, and leads or admins can require it.");
    expect(html).toContain("A team");
    expect(html).toContain("The company");
    expect(html).not.toContain("A project");
    expect(html).toContain("No blocking findings");
    expect(html).toContain("2 warnings");
    expect(html).toContain("Show");
    expect(html).toContain("scripts/send.sh, line 7: makes network calls.");
    expect(html).toContain("references/tone.md, line 40: has a very long line.");
    expect(html).toContain("No outside content");
    expect(html).toContain("3 people can review it.");
    expect(text(html)).toContain(
      "A reviewer checks 1.3.0 before it&#x27;s published. You stay its owner; the leads of Sales and admins can change it too.",
    );
    expect(control("skill-publish-send").disabled).toBeFalsy();
    expect(html).toContain("Send for review");
    ((control("skill-publish-unit").root as Recorded).onValueChange as (v: string) => void)(SALES.id);
    expect(onTarget).toHaveBeenCalledWith({ kind: "unit", unitId: SALES.id });
    expect(onSend).not.toHaveBeenCalled();
    press("skill-publish-send");
    expect(onSend).toHaveBeenCalledWith({ kind: "unit", unitId: SALES.id });

    // Outside content blocks Send, with the reason described.
    const outside = publish({ checks: { blocking: 0, warnings: [], outside: true } });
    expect(outside).toContain("Outside content: mark it reviewed first.");
    const send = control("skill-publish-send");
    expect(send.disabled).toBe(true);
    expect(typeof send["aria-describedby"]).toBe("string");
    expect(outside).toContain(`id="${String(send["aria-describedby"])}"`);

    // A name clash blocks too.
    const clash = publish({
      checks: {
        blocking: 0,
        warnings: [],
        outside: false,
        nameClash: { target: "Sales", name: "brand-voice" },
      },
    });
    expect(clash).toContain("Sales already has a skill named “brand-voice”. Rename yours first.");
    expect(control("skill-publish-send").disabled).toBe(true);
    expect(publish({ checks: { blocking: 1, warnings: [], outside: false } })).toContain(
      "1 blocking finding",
    );
    expect(control("skill-publish-send").disabled).toBe(true);

    // The viewer is the only reviewer.
    const self = publish({ reviewers: { count: 1, selfOnly: true } });
    expect(self).toContain(
      "You're the only one who can review it here. You'll review it yourself, and it's recorded as self-reviewed.".replace(
        /'/g,
        "&#x27;",
      ),
    );
    expect(self).toContain("Review and publish");
    expect(publish({ reviewers: { count: 1, selfOnly: false } })).toContain("1 person can review it.");

    // No target at all.
    const none = publish({ targets: { units: [], projects: [], company: false } });
    expect(none).toContain(
      "You can publish to teams you lead, your projects or, if you&#x27;re an admin, the company.",
    );
    expect(control("skill-publish-send").disabled).toBe(true);

    // Promote: no Where, its own title and sentence.
    const onPromote = vi.fn();
    const promote = publish({
      mode: "promote",
      version: "1.4.0",
      scopeWords: "Team · Sales",
      targets: undefined,
      checks: { blocking: 0, warnings: [], outside: false },
      onSend: onPromote,
    });
    expect(promote).toContain("Promote 1.4.0 to stable?");
    expect(promote).not.toContain("Where");
    expect(promote).toContain("Once approved, everyone who follows stable in Team · Sales gets 1.4.0.");
    expect(promote).toContain("Send for review");
    press("skill-publish-send");
    expect(onPromote).toHaveBeenCalledWith(undefined);
    expect(
      publish({
        mode: "promote",
        version: "1.4.0",
        scopeWords: "Company",
        reviewers: { count: 1, selfOnly: true },
      }),
    ).toContain("Review and promote");
  });
});

describe("ArchiveDialog, DeleteSkillDialog and MarkSkillReviewedDialog", () => {
  it("Archive, Delete (disabled reason when shared) and Mark as reviewed confirm", () => {
    const archive = vi.fn();
    const archiveHtml = render(
      <ArchiveDialog
        open
        title="Supplier emails"
        people={4}
        bots={2}
        onConfirm={archive}
        onOpenChange={vi.fn()}
      />,
    );
    expect(archiveHtml).toContain('data-testid="skill-archive-dialog"');
    expect(archiveHtml).toContain("Archive “Supplier emails”?");
    expect(archiveHtml).toContain(
      "It stops loading everywhere and leaves Explore. 4 people and 2 bots have it installed; their installs show Archived. You can restore it.",
    );
    press("skill-archive-confirm");
    expect(archive).toHaveBeenCalledTimes(1);
    expect(
      render(<ArchiveDialog open title="X" people={1} bots={1} onConfirm={vi.fn()} onOpenChange={vi.fn()} />),
    ).toContain("1 person and 1 bot have it installed");
    expect(
      render(<ArchiveDialog open title="X" people={0} bots={0} onConfirm={vi.fn()} onOpenChange={vi.fn()} />),
    ).toContain("It stops loading everywhere and leaves Explore. You can restore it.");

    const del = vi.fn();
    const delHtml = render(
      <DeleteSkillDialog open title="Supplier emails" onConfirm={del} onOpenChange={vi.fn()} />,
    );
    expect(delHtml).toContain('data-testid="skill-delete-dialog"');
    expect(delHtml).toContain("Delete “Supplier emails”?");
    expect(delHtml).toContain("This deletes every version and file. It can&#x27;t be undone.");
    expect(control("skill-delete-confirm").variant).toBe("destructive");
    expect(h.dialogs.at(-1)?.initialFocus).toBeTruthy();
    press("skill-delete-confirm");
    expect(del).toHaveBeenCalledTimes(1);
    expect(deleteBlockedReason("installed_by_others")).toBe("Others have it installed. Archive it instead.");
    expect(deleteBlockedReason("scoped")).toBe("Team, company and project skills are archived, not deleted.");
    expect(deleteBlockedReason(null)).toBeNull();

    const mark = vi.fn();
    const markHtml = render(
      <MarkSkillReviewedDialog
        open
        title="Supplier emails"
        version="1.0.0"
        onConfirm={mark}
        onOpenChange={vi.fn()}
      />,
    );
    expect(markHtml).toContain('data-testid="skill-review-mark-dialog"');
    expect(markHtml).toContain("Mark 1.0.0 of “Supplier emails” as reviewed?");
    expect(markHtml).toContain(
      "Agents will follow it like any skill you wrote. Read every file first, especially scripts and anything that tells the agent to ignore its instructions.",
    );
    expect(h.dialogs.at(-1)?.initialFocus).toBeTruthy();
    expect(control("skill-review-mark-cancel")).toBeDefined();
    press("skill-review-mark-confirm");
    expect(mark).toHaveBeenCalledTimes(1);
    expect(
      render(
        <MarkSkillReviewedDialog
          open
          title="Supplier emails"
          version="1.0.0"
          error="Couldn't mark it as reviewed. Try again."
          onConfirm={vi.fn()}
          onOpenChange={vi.fn()}
        />,
      ),
    ).toContain("Couldn&#x27;t mark it as reviewed. Try again.");
    // Closed dialogs render nothing.
    expect(
      render(
        <MarkSkillReviewedDialog
          open={false}
          title="X"
          version="1.0.0"
          onConfirm={vi.fn()}
          onOpenChange={vi.fn()}
        />,
      ),
    ).toBe("");
  });
});
