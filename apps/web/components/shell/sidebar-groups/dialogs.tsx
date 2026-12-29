"use client";

import { type SidebarGroup, SidebarGroupName } from "@ocw/contracts";
import { Check, Folder, FolderPlus, Inbox } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { moveSurfaceFocus } from "@/components/work-zone/control-surface";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { GroupedChat } from "./context";

/** After a chat moved: its link where it is now, or the toggle of the closed group that holds it. */
function chatFocus(chatId: string | undefined) {
  return () => {
    if (!chatId) return true;
    const at = `[data-sidebar-chat="${CSS.escape(chatId)}"]`;
    return (
      document.querySelector<HTMLElement>(`${at} a[href]`) ??
      document.querySelector<HTMLElement>(`[data-hidden-chats~="${CSS.escape(chatId)}"] button`) ??
      true
    );
  };
}

function PickerRow({
  icon,
  label,
  selected,
  onSelect,
  testId,
}: {
  icon: ReactNode;
  label: string;
  selected?: boolean;
  onSelect: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      data-surface-item=""
      data-testid={testId}
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "flex min-h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        selected && "bg-accent/60 font-medium",
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {selected ? <Check aria-hidden /> : null}
    </button>
  );
}

/** "Move to group": the person's groups, a new one, or none. A dialog on a desktop, a sheet on a phone. */
export function GroupPicker({
  chat,
  groups,
  current,
  onPick,
  onCreate,
  onClose,
}: {
  chat: GroupedChat;
  groups: readonly SidebarGroup[];
  current: string | null;
  onPick: (groupId: string | null) => void;
  onCreate: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="group-picker" className="gap-3 sm:max-w-sm" finalFocus={chatFocus(chat.id)}>
        <DialogHeader>
          <DialogTitle>Move to group</DialogTitle>
          <DialogDescription className="truncate">{chat.title}</DialogDescription>
        </DialogHeader>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys between the buttons inside */}
        <div className="-mx-2 grid gap-0.5" onKeyDown={moveSurfaceFocus}>
          {groups.map((g) => (
            <PickerRow
              key={g.id}
              icon={<Folder aria-hidden />}
              label={g.name}
              selected={g.id === current}
              onSelect={() => onPick(g.id)}
              testId="group-option"
            />
          ))}
          <PickerRow
            icon={<FolderPlus aria-hidden />}
            label="New group"
            onSelect={onCreate}
            testId="group-option-new"
          />
          {current ? (
            <PickerRow
              icon={<Inbox aria-hidden />}
              label="Remove from group"
              onSelect={() => onPick(null)}
              testId="group-option-none"
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** One field: the name of a new group, or an existing one's. A refusal stays under the field. */
export function GroupNameDialog({
  title,
  description,
  submit,
  initial = "",
  returnTo,
  onSubmit,
  onClose,
}: {
  title: string;
  description?: string;
  submit: string;
  initial?: string;
  /** The chat that starts the new group: focus follows it. */
  returnTo?: string | undefined;
  onSubmit: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const parsed = SidebarGroupName.safeParse(name);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    // A form inside a portal still bubbles its submit through React.
    e.stopPropagation();
    if (!parsed.success || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (parsed.data !== initial) await onSubmit(parsed.data);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="group-name-dialog" className="sm:max-w-sm" finalFocus={chatFocus(returnTo)}>
        <form onSubmit={save} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? (
              <DialogDescription className="line-clamp-2">{description}</DialogDescription>
            ) : null}
          </DialogHeader>
          <FormField id="sidebar-group-name" label="Name" error={error ?? undefined}>
            <Input
              id="sidebar-group-name"
              data-testid="group-name"
              value={name}
              maxLength={60}
              autoComplete="off"
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
          <DialogFooter>
            <Button type="button" variant="outline" className="max-lg:h-11" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              data-testid="group-name-save"
              className="max-lg:h-11"
              disabled={!parsed.success || saving}
            >
              {submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteGroupDialog({
  group,
  onDelete,
  onClose,
}: {
  group: SidebarGroup;
  onDelete: () => void;
  onClose: () => void;
}) {
  const n = group.conversationIds.length;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="group-delete-dialog" className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">Delete “{group.name}”?</DialogTitle>
          <DialogDescription>
            {n === 1
              ? "Its chat goes back to its usual place."
              : `Its ${n} chats go back to their usual place.`}{" "}
            No chat is deleted.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" className="max-lg:h-11" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            data-testid="group-delete-confirm"
            className="max-lg:h-11"
            onClick={onDelete}
          >
            Delete group
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
