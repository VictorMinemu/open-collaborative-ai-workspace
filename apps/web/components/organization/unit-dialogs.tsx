"use client";

import { ALLOWED_PARENT_KINDS, type OrgUnit, type UnitKind, UnitName } from "@ocw/contracts";
import { Check, FolderInput, MoreHorizontal, Network, Pencil, Plus, Trash2 } from "lucide-react";
import {
  createContext,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { useCreateUnit, useDeleteUnit, useMoveUnit, useRenameUnit } from "@/lib/org-queries";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import {
  ancestorsOf,
  canCreateInside,
  canManageUnit,
  KIND_META,
  KindIcon,
  type UnitNode,
  type UnitTreeModel,
} from "./unit-meta";

// ---------------------------------------------------------------- dialog state

/**
 * Where a team may be created from the Teams page (07.22 R8): the units the viewer may create inside
 * (`canCreateInside`), and the organization's top level for holders of org-level `unit.manage`.
 */
export interface ParentChoices {
  units: readonly OrgUnit[];
  topLevel: boolean;
}

export type UnitDialog =
  | {
      type: "create";
      kind: UnitKind;
      parent: OrgUnit | null;
      /** With choices the dialog shows an "Inside" picker and a Team / Department choice (Teams page). */
      parentChoices?: ParentChoices;
    }
  | { type: "rename"; unit: UnitNode }
  | { type: "move"; unit: UnitNode }
  | { type: "delete"; unit: UnitNode };

interface UnitDialogsValue {
  open: (dialog: UnitDialog) => void;
}

const UnitDialogsContext = createContext<UnitDialogsValue | null>(null);

export function useUnitDialogs(): UnitDialogsValue {
  const ctx = useContext(UnitDialogsContext);
  if (!ctx) throw new Error("useUnitDialogs needs <UnitDialogsProvider>");
  return ctx;
}

/** Shown on a unit that still holds teams or projects (the API answers 409 unit_has_children). */
export const DELETE_BLOCKED_HINT = "Remove its teams and projects first";

/** One instance of each dialog for the whole page; rows, the detail and the empty state open them. */
export function UnitDialogsProvider({
  tree,
  onCreated,
  onMoved,
  onDeleted,
  children,
}: {
  tree: UnitTreeModel;
  onCreated: (unit: OrgUnit) => void;
  onMoved: (unit: OrgUnit) => void;
  onDeleted: (unit: OrgUnit) => void;
  children: ReactNode;
}) {
  const [dialog, setDialog] = useState<UnitDialog | null>(null);
  // Keep the last dialog mounted while it animates out.
  const [last, setLast] = useState<UnitDialog | null>(null);
  const open = useCallback((d: UnitDialog) => {
    setLast(d);
    setDialog(d);
  }, []);
  const close = () => setDialog(null);
  const shown = dialog ?? last;
  const isOpen = (type: UnitDialog["type"]) => dialog?.type === type;
  const value = useMemo(() => ({ open }), [open]);

  return (
    <UnitDialogsContext.Provider value={value}>
      {children}
      {shown?.type === "create" ? (
        <CreateUnitDialog
          // A new kind or parent starts from fresh state (no stale title while the dialog opens).
          key={`${shown.kind}:${shown.parent?.id ?? "top"}`}
          open={isOpen("create")}
          onClose={close}
          kind={shown.kind}
          parent={shown.parent}
          parentChoices={shown.parentChoices}
          byId={tree.byId}
          onCreated={onCreated}
        />
      ) : shown?.type === "rename" ? (
        <RenameUnitDialog open={isOpen("rename")} onClose={close} unit={shown.unit} />
      ) : shown?.type === "move" ? (
        <MoveUnitDialog
          open={isOpen("move")}
          onClose={close}
          unit={shown.unit}
          tree={tree}
          onMoved={onMoved}
        />
      ) : shown?.type === "delete" ? (
        <DeleteUnitDialog open={isOpen("delete")} onClose={close} unit={shown.unit} onDeleted={onDeleted} />
      ) : null}
    </UnitDialogsContext.Provider>
  );
}

/** User-facing text for the units API's domain errors. */
export function unitErrorMessage(err: unknown): string {
  if (isApiError(err)) {
    switch (err.code) {
      case "unit_name_taken":
        return "A unit with this name already exists here";
      case "unit_cycle":
        return "A unit cannot move inside itself";
      case "unit_has_children":
        return DELETE_BLOCKED_HINT;
      case "unit_not_found":
        return "This unit no longer exists. Someone may have deleted it.";
      default:
        return errorMessage(err);
    }
  }
  return errorMessage(err);
}

// ---------------------------------------------------------------- actions menu

/** Teams and departments: the kinds `unit.subunits.manage` may create (the API's sub-unit rule, D-03). */
const SUBUNIT_KINDS: readonly UnitKind[] = ["team", "department"];

/**
 * What a unit's menu offers, from the API's `viewerCan` only: `unit.manage` keeps every item (create, rename, move,
 * delete); `unit.subunits.manage` alone offers creating teams and departments inside (07.22 D-03). Rename, move and
 * delete stay behind `unit.manage` here; the API decides every action again.
 */
export function createMenuKinds(
  unit: OrgUnit,
  createKinds: readonly UnitKind[],
): { create: UnitKind[]; manage: boolean } {
  if (canManageUnit(unit)) return { create: [...createKinds], manage: true };
  if (canCreateInside(unit))
    return { create: createKinds.filter((k) => SUBUNIT_KINDS.includes(k)), manage: false };
  return { create: [], manage: false };
}

/** The per-unit menu (tree rows and the detail header). Renders nothing when the viewer has no action. */
export function UnitActionsMenu({
  unit,
  createKinds,
  className,
  variant = "ghost",
}: {
  unit: UnitNode;
  /** Kinds that may be created inside this unit (`childKinds(unit.kind)` from unit-tree). */
  createKinds: readonly UnitKind[];
  className?: string;
  variant?: "ghost" | "outline";
}) {
  const dialogs = useUnitDialogs();
  const { create, manage } = createMenuKinds(unit, createKinds);
  if (create.length === 0 && !manage) return null;
  const hasChildren = unit.children.length > 0;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="icon-sm"
            variant={variant}
            aria-label={`Actions for ${unit.name}`}
            data-testid="unit-menu"
            className={cn("text-muted-foreground", className)}
            onClick={(e) => e.stopPropagation()}
          />
        }
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60" onClick={(e) => e.stopPropagation()}>
        {create.map((kind) => {
          const Icon = KIND_META[kind].icon;
          return (
            <DropdownMenuItem key={kind} onClick={() => dialogs.open({ type: "create", kind, parent: unit })}>
              <Icon /> Add {KIND_META[kind].label.toLowerCase()}
            </DropdownMenuItem>
          );
        })}
        {manage ? (
          <>
            {create.length > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem onClick={() => dialogs.open({ type: "rename", unit })}>
              <Pencil /> Rename…
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => dialogs.open({ type: "move", unit })}>
              <FolderInput /> Move to…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={hasChildren}
              onClick={() => dialogs.open({ type: "delete", unit })}
              className="items-start"
            >
              <Trash2 className="mt-0.5" />
              <span className="grid gap-0.5">
                Delete…
                {hasChildren ? (
                  <span data-testid="delete-blocked" className="font-normal text-muted-foreground text-xs">
                    {DELETE_BLOCKED_HINT}
                  </span>
                ) : null}
              </span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------- create

type TeamKind = "team" | "department";

const KIND_CHOICE: Record<TeamKind, string> = {
  team: "People who work together.",
  department: "A group of teams.",
};

/** The kinds the Teams page may create in `parent` (ALLOWED_PARENT_KINDS): a team holds teams; the top level departments. */
export function createKindChoices(parent: Pick<OrgUnit, "kind"> | null): TeamKind[] {
  return (["team", "department"] as const).filter((k) =>
    ALLOWED_PARENT_KINDS[k].includes(parent?.kind ?? null),
  );
}

export interface ParentChoiceItem {
  /** null = the organization's top level. */
  value: string | null;
  label: string;
  unit: OrgUnit | null;
  /** "Engineering › Web" (ancestors only), "" at the top. */
  trail: string;
}

/** The "Inside" options: the top level first (admins only), then the units the viewer may create in, by name. */
export function parentChoiceItems(
  choices: ParentChoices,
  orgName: string,
  byId: Map<string, OrgUnit>,
): ParentChoiceItem[] {
  const units = [...choices.units]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }))
    .map(
      (u): ParentChoiceItem => ({
        value: u.id,
        label: u.name,
        unit: u,
        trail: ancestorsOf(u, byId)
          .map((a) => a.name)
          .join(" › "),
      }),
    );
  return choices.topLevel
    ? [{ value: null, label: `Top level of ${orgName}`, unit: null, trail: "" }, ...units]
    : units;
}

const TOP_LEVEL = "top";

const ARROW_STEP: Readonly<Record<string, number>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

/**
 * Team / Department (07.22 UI-SPEC Copywriting "New team dialog"): one tab stop, arrows move and choose. A kind the
 * chosen parent cannot hold is disabled.
 */
export function CreateKindChoice({
  value,
  allowed,
  onChange,
}: {
  value: UnitKind;
  allowed: readonly UnitKind[];
  onChange: (kind: TeamKind) => void;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = ARROW_STEP[e.key];
    const radios = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    if (step === undefined || radios.length === 0) return;
    e.preventDefault();
    const from = radios.indexOf(document.activeElement as HTMLButtonElement);
    const next = radios[(from + step + radios.length) % radios.length];
    next?.focus();
    next?.click();
  };
  // One tab stop: the chosen kind, or the first allowed one when the chosen kind is not allowed here.
  const tabStop = allowed.includes(value) ? value : allowed[0];
  return (
    <div
      role="radiogroup"
      aria-label="Kind"
      data-testid="unit-kind-choice"
      onKeyDown={onKeyDown}
      className="divide-y rounded-xl border"
    >
      {(["team", "department"] as const).map((kind) => {
        const checked = value === kind;
        const disabled = !allowed.includes(kind);
        return (
          <button
            key={kind}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={disabled}
            tabIndex={kind === tabStop ? 0 : -1}
            data-kind={kind}
            onClick={() => onChange(kind)}
            className={cn(
              "flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left outline-none transition-colors first:rounded-t-xl last:rounded-b-xl max-md:min-h-11",
              "focus-visible:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset enabled:hover:bg-accent/50",
              "disabled:cursor-not-allowed aria-checked:bg-brand-soft/60 dark:aria-checked:bg-brand-soft/40",
            )}
          >
            <KindIcon kind={kind} className={cn(disabled && "opacity-50")} />
            <span className={cn("min-w-0 flex-1 text-sm", disabled && "text-muted-foreground")}>
              <span className="font-medium">{KIND_META[kind].label}</span>
              <span className="text-muted-foreground"> — {KIND_CHOICE[kind]}</span>
            </span>
            <Check
              aria-hidden
              className={cn("size-4 shrink-0 text-primary", checked ? "opacity-100" : "opacity-0")}
            />
          </button>
        );
      })}
    </div>
  );
}

function ParentPicker({
  items,
  value,
  onChange,
}: {
  items: readonly ParentChoiceItem[];
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const selectItems = items.map((i) => ({ value: i.value ?? TOP_LEVEL, label: i.label }));
  return (
    <Select
      items={selectItems}
      value={value ?? TOP_LEVEL}
      onValueChange={(v) => (v ? onChange(v === TOP_LEVEL ? null : String(v)) : undefined)}
    >
      <SelectTrigger id="unit-parent" data-testid="unit-parent" aria-label="Inside" className="max-md:h-11" />
      <SelectContent className="max-h-72 overflow-y-auto">
        {items.map((i) => (
          <SelectItem
            key={i.value ?? TOP_LEVEL}
            value={i.value ?? TOP_LEVEL}
            data-testid="unit-parent-option"
            className="max-md:min-h-11"
          >
            <span className="flex min-w-0 items-center gap-2">
              {i.unit ? (
                <KindIcon kind={i.unit.kind} />
              ) : (
                <span
                  aria-hidden
                  className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
                >
                  <Network className="size-3.5" />
                </span>
              )}
              <span className="grid min-w-0">
                <span className="truncate">{i.label}</span>
                {i.trail ? <span className="truncate text-muted-foreground text-xs">{i.trail}</span> : null}
              </span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Location({ parent, byId }: { parent: OrgUnit | null; byId: Map<string, OrgUnit> }) {
  const me = useMe({ enabled: false });
  const trail = parent ? [...ancestorsOf(parent, byId), parent] : [];
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground text-xs">
      <span>{parent ? "Inside" : "At the top level of"}</span>
      {parent ? (
        trail.map((u, i) => (
          <span key={u.id} className="inline-flex min-w-0 items-center gap-1">
            {i > 0 ? <span aria-hidden>›</span> : null}
            <KindIcon kind={u.kind} className="size-4 rounded [&_svg]:size-2.5" />
            <span className="max-w-[12rem] truncate font-medium text-foreground">{u.name}</span>
          </span>
        ))
      ) : (
        <span className="font-medium text-foreground">
          {me.data?.organization.name ?? "your organization"}
        </span>
      )}
    </p>
  );
}

function CreateUnitDialog({
  open,
  onClose,
  kind: initialKind,
  parent: initialParent,
  parentChoices,
  byId,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  kind: UnitKind;
  parent: OrgUnit | null;
  parentChoices?: ParentChoices | undefined;
  byId: Map<string, OrgUnit>;
  onCreated: (unit: OrgUnit) => void;
}) {
  const create = useCreateUnit();
  const me = useMe({ enabled: false });
  const [name, setName] = useState("");
  const [error, setError] = useState<string | undefined>();
  // Settings opens the dialog with a fixed parent and kind; the Teams page lets the viewer choose both.
  const [kind, setKind] = useState<UnitKind>(initialKind);
  const [parentId, setParentId] = useState<string | null>(initialParent?.id ?? null);
  const parent = parentChoices
    ? parentId
      ? (parentChoices.units.find((u) => u.id === parentId) ?? null)
      : null
    : initialParent;
  const meta = KIND_META[kind];
  const items = parentChoices
    ? parentChoiceItems(parentChoices, me.data?.organization.name ?? "your organization", byId)
    : [];

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset each time the dialog opens
  useEffect(() => {
    if (!open) return;
    setName("");
    setError(undefined);
    setKind(initialKind);
    setParentId(initialParent?.id ?? null);
    create.reset();
  }, [open, initialKind, initialParent?.id]);

  function chooseParent(id: string | null) {
    setParentId(id);
    setError(undefined);
    const next = id ? (parentChoices?.units.find((u) => u.id === id) ?? null) : null;
    const allowed = createKindChoices(next);
    if (!allowed.some((k) => k === kind) && allowed[0]) setKind(allowed[0]);
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = UnitName.safeParse(name);
    if (!parsed.success) {
      setError(name.trim() ? "Use 80 characters or fewer" : "Enter a name");
      return;
    }
    // A chosen unit that left the choices (deleted, or the right was lost) never falls back to the top level.
    if (parentChoices && parent === null && (parentId !== null || !parentChoices.topLevel)) {
      setError("Choose where to create it");
      return;
    }
    try {
      const unit = await create.mutateAsync({ kind, name: parsed.data, parentId: parent?.id ?? null });
      toast.success(`${meta.label} “${unit.name}” created`);
      onCreated(unit);
      onClose();
    } catch (err) {
      setError(unitErrorMessage(err));
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="unit-dialog">
        <form onSubmit={onSubmit} noValidate className="grid gap-5">
          <DialogHeader>
            <div className="flex items-center gap-3">
              <KindIcon kind={kind} size="md" />
              <DialogTitle>
                {parent && !parentChoices
                  ? `Add ${meta.label.toLowerCase()}`
                  : `New ${meta.label.toLowerCase()}`}
              </DialogTitle>
            </div>
            <DialogDescription>{meta.blurb}</DialogDescription>
          </DialogHeader>
          <DialogBody className="grid gap-2">
            <Label htmlFor="unit-name">Name</Label>
            <Input
              id="unit-name"
              autoFocus
              autoComplete="off"
              maxLength={80}
              placeholder={meta.placeholder}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(undefined);
              }}
              aria-invalid={!!error}
              aria-describedby={error ? "unit-name-error" : parentChoices ? undefined : "unit-name-location"}
            />
            {error ? (
              <p id="unit-name-error" role="alert" className="text-[13px] text-destructive">
                {error}
              </p>
            ) : parentChoices ? null : (
              <div id="unit-name-location">
                <Location parent={parent} byId={byId} />
              </div>
            )}
            {parentChoices ? (
              <>
                <Label htmlFor="unit-parent" className="mt-3">
                  Inside
                </Label>
                <ParentPicker items={items} value={parentId} onChange={chooseParent} />
                <div className="mt-3">
                  <CreateKindChoice
                    value={kind}
                    allowed={createKindChoices(parent)}
                    onChange={(k) => {
                      setKind(k);
                      setError(undefined);
                    }}
                  />
                </div>
              </>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending} data-testid="unit-dialog-submit">
              {create.isPending ? <Spinner /> : <Plus />}
              Create {meta.label.toLowerCase()}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- rename

function RenameUnitDialog({ open, onClose, unit }: { open: boolean; onClose: () => void; unit: UnitNode }) {
  const rename = useRenameUnit();
  const [name, setName] = useState(unit.name);
  const [error, setError] = useState<string | undefined>();
  const meta = KIND_META[unit.kind];

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset each time the dialog opens
  useEffect(() => {
    if (!open) return;
    setName(unit.name);
    setError(undefined);
    rename.reset();
  }, [open, unit.id]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = UnitName.safeParse(name);
    if (!parsed.success) {
      setError(name.trim() ? "Use 80 characters or fewer" : "Enter a name");
      return;
    }
    if (parsed.data === unit.name) {
      onClose();
      return;
    }
    try {
      const updated = await rename.mutateAsync({ id: unit.id, name: parsed.data });
      toast.success(`Renamed to “${updated.name}”`);
      onClose();
    } catch (err) {
      setError(unitErrorMessage(err));
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="unit-dialog">
        <form onSubmit={onSubmit} noValidate className="grid gap-5">
          <DialogHeader>
            <div className="flex items-center gap-3">
              <KindIcon kind={unit.kind} size="md" />
              <DialogTitle>Rename {meta.label.toLowerCase()}</DialogTitle>
            </div>
            <DialogDescription>Members, leads and access rules stay as they are.</DialogDescription>
          </DialogHeader>
          <DialogBody className="grid gap-2">
            <Label htmlFor="unit-rename">Name</Label>
            <Input
              id="unit-rename"
              autoFocus
              autoComplete="off"
              maxLength={80}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(undefined);
              }}
              onFocus={(e) => e.currentTarget.select()}
              aria-invalid={!!error}
              aria-describedby={error ? "unit-rename-error" : undefined}
            />
            {error ? (
              <p id="unit-rename-error" role="alert" className="text-[13px] text-destructive">
                {error}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={rename.isPending} data-testid="unit-dialog-submit">
              {rename.isPending ? <Spinner /> : <Check />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- move

interface MoveOption {
  /** null = the organization's top level. */
  id: string | null;
  unit: UnitNode | null;
  label: string;
  hint: string;
  disabled: boolean;
  current: boolean;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Parent picker: the organization's top level and every unit whose kind may contain `unit`
 * (ALLOWED_PARENT_KINDS). The unit itself and its own subtree are disabled; the API rejects cycles anyway
 * (409 unit_cycle under the per-organization lock).
 */
function moveOptions(unit: UnitNode, tree: UnitTreeModel, orgName: string): MoveOption[] {
  const allowed = ALLOWED_PARENT_KINDS[unit.kind];
  const plural = KIND_META[unit.kind].plural;
  const top: MoveOption = {
    id: null,
    unit: null,
    label: `${orgName} (top level)`,
    current: unit.parentId === null,
    disabled: !allowed.includes(null) || unit.parentId === null,
    hint: !allowed.includes(null)
      ? `${capitalize(plural)} cannot be top level`
      : unit.parentId === null
        ? "Current location"
        : "Top level of the organization",
  };
  const units = tree.ordered
    .filter((u) => allowed.includes(u.kind))
    .map((u): MoveOption => {
      const own = u.id === unit.id || u.path.includes(unit.id);
      const current = unit.parentId === u.id;
      const trail = ancestorsOf(u, tree.byId)
        .map((a) => a.name)
        .join(" › ");
      return {
        id: u.id,
        unit: u,
        label: u.name,
        current,
        disabled: own || current || !canManageUnit(u),
        hint: own
          ? u.id === unit.id
            ? `This ${KIND_META[unit.kind].label.toLowerCase()}`
            : `Inside ${unit.name}`
          : current
            ? "Current location"
            : !canManageUnit(u)
              ? "You cannot manage this unit"
              : trail || "Top level",
      };
    });
  return [top, ...units];
}

function MoveUnitDialog({
  open,
  onClose,
  unit,
  tree,
  onMoved,
}: {
  open: boolean;
  onClose: () => void;
  unit: UnitNode;
  tree: UnitTreeModel;
  onMoved: (unit: OrgUnit) => void;
}) {
  const move = useMoveUnit();
  const me = useMe({ enabled: false });
  /** undefined = nothing chosen yet; null = top level. */
  const [target, setTarget] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | undefined>();
  const options = moveOptions(unit, tree, me.data?.organization.name ?? "Organization");
  const meta = KIND_META[unit.kind];

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset each time the dialog opens
  useEffect(() => {
    if (!open) return;
    setTarget(undefined);
    setError(undefined);
    move.reset();
  }, [open, unit.id]);

  async function onSubmit() {
    if (target === undefined) return;
    try {
      const moved = await move.mutateAsync({ id: unit.id, parentId: target });
      const where = target === null ? "the top level" : (tree.byId.get(target)?.name ?? "its new parent");
      toast.success(`Moved “${moved.name}” to ${where}`);
      onMoved(moved);
      onClose();
    } catch (err) {
      setError(unitErrorMessage(err));
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="move-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-3">
            <KindIcon kind={unit.kind} size="md" />
            <DialogTitle className="truncate">Move “{unit.name}”</DialogTitle>
          </div>
          <DialogDescription>
            Choose its new parent. Everything inside it moves too; members and leads keep their place.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div
            role="radiogroup"
            aria-label={`New parent for ${unit.name}`}
            className="scrollbar-thin max-h-[min(22rem,45dvh)] divide-y overflow-y-auto rounded-xl border"
          >
            {options.map((o) => {
              const checked = target === o.id && !o.disabled;
              return (
                <button
                  key={o.id ?? "root"}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={o.disabled}
                  data-testid="move-target"
                  data-target={o.id ?? "root"}
                  onClick={() => {
                    setTarget(o.id);
                    setError(undefined);
                  }}
                  className={cn(
                    "flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left outline-none transition-colors first:rounded-t-xl last:rounded-b-xl",
                    "focus-visible:bg-accent/60 enabled:hover:bg-accent/50 disabled:cursor-not-allowed",
                    checked && "bg-primary/8 enabled:hover:bg-primary/10",
                  )}
                >
                  {o.unit ? (
                    <KindIcon kind={o.unit.kind} size="md" className={cn(o.disabled && "opacity-50")} />
                  ) : (
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground",
                        o.disabled && "opacity-50",
                      )}
                    >
                      <Network className="size-4" />
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block truncate font-medium text-sm",
                        o.disabled && "text-muted-foreground",
                      )}
                      title={o.label}
                    >
                      {o.label}
                    </span>
                    <span className="block truncate text-muted-foreground text-xs" title={o.hint}>
                      {o.hint}
                    </span>
                  </span>
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-full border",
                      checked ? "border-primary bg-primary text-primary-foreground" : "border-input",
                      o.disabled && "opacity-40",
                    )}
                  >
                    {checked ? <Check className="size-2.5" strokeWidth={3} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
          {error ? (
            <p role="alert" className="mt-2 text-[13px] text-destructive">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={target === undefined || move.isPending}
            onClick={() => void onSubmit()}
            data-testid="move-submit"
          >
            {move.isPending ? <Spinner /> : <FolderInput />}
            Move {meta.label.toLowerCase()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- delete

function DeleteUnitDialog({
  open,
  onClose,
  unit,
  onDeleted,
}: {
  open: boolean;
  onClose: () => void;
  unit: UnitNode;
  onDeleted: (unit: OrgUnit) => void;
}) {
  const del = useDeleteUnit();
  const [error, setError] = useState<string | undefined>();
  const kind = KIND_META[unit.kind].label.toLowerCase();

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset each time the dialog opens
  useEffect(() => {
    if (!open) return;
    setError(undefined);
    del.reset();
  }, [open, unit.id]);

  async function onConfirm() {
    try {
      await del.mutateAsync(unit.id);
      toast.success(`“${unit.name}” deleted`);
      onDeleted(unit);
      onClose();
    } catch (err) {
      setError(unitErrorMessage(err));
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="delete-unit-dialog">
        <DialogHeader>
          <DialogTitle className="break-words">Delete “{unit.name}”?</DialogTitle>
          <DialogDescription>
            {unit.memberCount > 0
              ? `${unit.memberCount} ${unit.memberCount === 1 ? "person loses" : "people lose"} the access they get through this ${kind}. `
              : ""}
            Access rules scoped to it are deleted too. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={del.isPending}
            onClick={() => void onConfirm()}
            data-testid="confirm-delete-unit"
          >
            {del.isPending ? <Spinner /> : <Trash2 />} Delete {kind}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
