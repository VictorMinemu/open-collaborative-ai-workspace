"use client";

import { Menu } from "@base-ui/react/menu";
import { AI_CHAT_TITLE_MAX, type AiChatSummary, type Permission } from "@ocw/contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  Ellipsis,
  Pencil,
  Rocket,
  SquarePen,
  UserPlus,
} from "lucide-react";
import Link from "next/link";
import {
  createContext,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { TransferDialog } from "@/components/sharing/transfer-dialog";
import { buttonVariants } from "@/components/ui/button";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { moveSurfaceFocus, useSheetSurface } from "@/components/work-zone/control-surface";
import { useChatLaunch } from "@/components/work-zone/new-session-dialog";
import { updateAiChat } from "@/lib/ai-chat-queries";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * The AI chat header (05-10, AICHAT-04): the title, renamed in place (click it, Enter saves, Escape cancels), and a
 * menu with Rename and Archive/Unarchive. Later plans add their own items through `extraMenuItems` (05-11 settings,
 * 05-13 share) as `AiChatMenuItem`s, which render as menu rows on a desktop and as sheet rows at 390.
 */

// ---------------------------------------------------------------- menu (dropdown ≥ sm, bottom sheet at 390)

const MenuSurface = createContext<{ sheet: boolean; close: () => void }>({ sheet: false, close: () => {} });

/**
 * One row of an AI chat menu (header or list row). A `disabled` row stays focusable (`aria-disabled`, never acted on)
 * and says why in `description`, a second line that is also its `aria-describedby`; `trailing` is right-aligned muted
 * text (a resolved time).
 */
export function AiChatMenuItem({
  icon,
  children,
  onSelect,
  testId,
  variant,
  disabled = false,
  description,
  trailing,
}: {
  icon: ReactNode;
  children: ReactNode;
  onSelect: () => void;
  testId?: string;
  variant?: "default" | "destructive";
  disabled?: boolean;
  description?: string | null;
  trailing?: ReactNode;
}) {
  const surface = useContext(MenuSurface);
  const descriptionId = useId();
  const describedBy = description ? descriptionId : undefined;
  const label = description ? (
    <span className="grid min-w-0 flex-1 gap-0.5">
      <span className={cn(disabled && "text-muted-foreground")}>{children}</span>
      <span id={descriptionId} className="text-[12px] text-muted-foreground leading-snug">
        {description}
      </span>
    </span>
  ) : disabled ? (
    <span className="text-muted-foreground">{children}</span>
  ) : (
    children
  );
  const end = trailing ? (
    <span className="ml-auto shrink-0 pl-3 text-[12px] text-muted-foreground tabular-nums">{trailing}</span>
  ) : null;
  if (surface.sheet) {
    return (
      <button
        type="button"
        data-surface-item
        data-testid={testId}
        aria-disabled={disabled || undefined}
        aria-describedby={describedBy}
        onClick={() => {
          if (disabled) return;
          surface.close();
          onSelect();
        }}
        className={cn(
          "flex w-full items-center gap-3 rounded-xl px-3 text-left text-[15px] outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/30 [&_svg]:size-[18px] [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
          variant === "destructive" && "text-destructive [&_svg]:text-destructive",
          disabled && "cursor-not-allowed hover:bg-transparent",
          description ? "min-h-12 items-start py-2.5 [&_svg]:mt-0.5" : "h-12",
        )}
      >
        {icon}
        {label}
        {end}
      </button>
    );
  }
  return (
    <DropdownMenuItem
      data-testid={testId}
      variant={variant}
      disabled={disabled}
      aria-describedby={describedBy}
      onClick={onSelect}
      className={cn(disabled && "data-disabled:opacity-100", description && "items-start [&_svg]:mt-0.5")}
    >
      {icon}
      {label}
      {end}
    </DropdownMenuItem>
  );
}

/** A divider between groups of an AI chat menu's rows: a menu separator on a desktop, a hairline in the sheet. */
export function AiChatMenuSeparator() {
  const surface = useContext(MenuSurface);
  if (surface.sheet) return <div role="separator" className="mx-3 my-1 h-px bg-border" />;
  return <DropdownMenuSeparator />;
}

/**
 * A chat's menu: a dropdown on a desktop, a bottom sheet on a phone (D-16), controlled by the caller. `sheet` makes it
 * a sheet at every width (a menu opened from another menu's row, which has no trigger of its own: `trigger` is then
 * optional). `labelled` repeats the title as the dropdown's first, muted line (the sheet always shows it).
 */
export function AiChatMenu({
  trigger,
  title,
  open,
  onOpenChange,
  testId,
  align = "end",
  sheet: forceSheet = false,
  sheetReturnFocus,
  labelled = false,
  contentClassName,
  portalLabel,
  children,
}: {
  trigger?: ReactElement;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  testId: string;
  align?: "start" | "end";
  sheet?: boolean;
  sheetReturnFocus?: RefObject<HTMLElement | null> | undefined;
  labelled?: boolean;
  contentClassName?: string;
  portalLabel?: string;
  children: ReactNode;
}) {
  const narrow = useSheetSurface();
  const close = () => onOpenChange(false);
  if (narrow || forceSheet || !trigger) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        {trigger ? <SheetTrigger render={trigger} /> : null}
        <SheetContent
          side="bottom"
          data-testid={testId}
          data-surface="sheet"
          {...(sheetReturnFocus ? { finalFocus: sheetReturnFocus } : {})}
          onKeyDown={moveSurfaceFocus}
          className="h-auto max-h-[85dvh] gap-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" aria-hidden />
          <SheetTitle className="shrink-0 truncate px-5 pt-3 pr-12 pb-2 text-[15px]">{title}</SheetTitle>
          <div className="scrollbar-thin grid min-h-0 gap-0.5 overflow-y-auto overscroll-contain px-2">
            <MenuSurface.Provider value={{ sheet: true, close }}>{children}</MenuSurface.Provider>
          </div>
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Menu.Root open={open} onOpenChange={onOpenChange}>
      <Menu.Trigger render={trigger} />
      <DropdownMenuContent
        align={align}
        portalLabel={portalLabel}
        data-testid={testId}
        className={cn("min-w-44", contentClassName)}
      >
        <MenuSurface.Provider value={{ sheet: false, close }}>
          {labelled ? (
            <Menu.Group>
              <DropdownMenuLabel>{title}</DropdownMenuLabel>
              {children}
            </Menu.Group>
          ) : (
            children
          )}
        </MenuSurface.Provider>
      </DropdownMenuContent>
    </Menu.Root>
  );
}

/**
 * Rename and Archive/Unarchive, shared by the header and the list rows. Both need `ai_chat.manage` (owner only, P-04):
 * `viewerCan` is the server's decision for the viewer; absent (the member's own list rows) means their own chat.
 */
export function AiChatStandardItems({
  chat,
  onRename,
  viewerCan,
}: {
  chat: AiChatSummary;
  onRename: () => void;
  viewerCan?: readonly Permission[] | undefined;
}) {
  const qc = useQueryClient();
  const setArchived = async (archived: boolean) => {
    try {
      await updateAiChat(qc, chat.id, { archived });
      toast.success(archived ? "Chat archived" : "Chat restored");
    } catch (err) {
      toast.error(archived ? "Couldn't archive the chat" : "Couldn't restore the chat", {
        description: errorMessage(err),
      });
    }
  };
  if (viewerCan && !viewerCan.includes("ai_chat.manage")) return null;
  return (
    <>
      <AiChatMenuItem icon={<Pencil />} testId="ai-chat-menu-rename" onSelect={onRename}>
        Rename
      </AiChatMenuItem>
      {chat.archived ? (
        <AiChatMenuItem
          icon={<ArchiveRestore />}
          testId="ai-chat-menu-unarchive"
          onSelect={() => void setArchived(false)}
        >
          Unarchive
        </AiChatMenuItem>
      ) : (
        <AiChatMenuItem
          icon={<Archive />}
          testId="ai-chat-menu-archive"
          onSelect={() => void setArchived(true)}
        >
          Archive
        </AiChatMenuItem>
      )}
    </>
  );
}

// ---------------------------------------------------------------- inline rename

/** What leaving the title field saves: the trimmed title, or null when it is empty or unchanged (nothing to save). */
export function titleToSave(value: string, current: string): string | null {
  const title = value.trim();
  return !title || title === current ? null : title;
}

/**
 * Saves a new title: through `onSave` when the caller owns the chat's data (an agent chat, 07.23 R5), else as the AI
 * chat's rename (`updateAiChat`, unchanged). A refusal toasts "Couldn't rename the chat"; the caller's cache rolls back.
 */
export async function commitChatTitle(
  qc: QueryClient,
  chatId: string,
  title: string,
  onSave?: (title: string) => unknown,
): Promise<void> {
  try {
    if (onSave) await onSave(title);
    else await updateAiChat(qc, chatId, { title });
  } catch (err) {
    toast.error("Couldn't rename the chat", { description: errorMessage(err) });
  }
}

/**
 * The title as an input: Enter or leaving the field saves (trimmed; empty or unchanged cancels), Escape cancels.
 * `onDone` runs when editing ends either way. Without `onSave` it renames an AI chat (`updateAiChat`); with it, the
 * caller saves (an agent chat's PATCH, 07.23 R5).
 */
export function AiChatTitleInput({
  chat,
  onDone,
  onSave,
  className,
  testId = "ai-chat-title-input",
}: {
  chat: Pick<AiChatSummary, "id" | "title">;
  onDone: () => void;
  /** Saves the trimmed, changed title instead of the AI chat rename; a rejection toasts the rename failure. */
  onSave?: (title: string) => unknown;
  className?: string;
  testId?: string;
}) {
  const qc = useQueryClient();
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(chat.title);
  const settled = useRef(false);

  useEffect(() => {
    // After the opening menu closed and returned focus to its trigger.
    const t = requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.select();
    });
    return () => cancelAnimationFrame(t);
  }, []);

  async function save() {
    if (settled.current) return;
    settled.current = true;
    const title = titleToSave(value, chat.title);
    onDone();
    if (title === null) return;
    await commitChatTitle(qc, chat.id, title, onSave);
  }

  return (
    <input
      ref={ref}
      data-testid={testId}
      aria-label="Chat title"
      value={value}
      maxLength={AI_CHAT_TITLE_MAX}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          void save();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          settled.current = true;
          onDone();
        }
      }}
      onBlur={() => void save()}
      className={cn(
        "h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-medium text-[14px] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 sm:text-[15px] dark:bg-input/25",
        className,
      )}
    />
  );
}

// ---------------------------------------------------------------- header

/**
 * The header of an open chat. `viewerCan` (the server's decisions, 06-03) hides what the viewer may not do: a grantee
 * gets no rename and no menu at all when nothing in it is theirs (`extraMenuItems` null). A shared chat shows its
 * participants (presence and how widely it is shared, 06-12) before the menu.
 */
export function AiChatHeader({
  chat,
  viewerCan,
  extraMenuItems,
  participants,
}: {
  chat: AiChatSummary;
  viewerCan?: readonly Permission[] | undefined;
  extraMenuItems?: ReactNode;
  /** Who is in a shared chat and how widely it is shared (06-12, `AiChatParticipants`), beside the title. */
  participants?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const canManage = !viewerCan || viewerCan.includes("ai_chat.manage");
  const [inviting, setInviting] = useState(false);
  const canInvite =
    !chat.archived &&
    (chat.access === undefined || chat.access === "owner") &&
    viewerCan?.includes("ai_chat.share");
  const launch = useChatLaunch(canInvite ? { kind: "ai_chat", conversationId: chat.id } : null, chat.title);
  const hasMenu = canManage || canInvite || !!extraMenuItems;
  // A chat someone shared with the viewer says whose it is (06-03); the owner's own header is unchanged.
  const sharedBy = chat.access !== undefined && chat.access !== "owner" ? chat.owner?.displayName : undefined;

  return (
    <header
      className="flex h-12 shrink-0 items-center gap-1 px-2 sm:h-14 sm:px-4"
      data-testid="ai-chat-header"
    >
      <BackToChats />
      {editing && canManage ? (
        <AiChatTitleInput chat={chat} onDone={() => setEditing(false)} className="mx-1" />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <h1 className="flex min-w-0 items-center">
            {canManage ? (
              <button
                type="button"
                data-testid="ai-chat-title"
                title="Rename"
                onClick={() => setEditing(true)}
                className="min-w-0 truncate rounded-md px-1 py-0.5 text-left font-medium text-[14px] tracking-tight outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-[15px]"
              >
                {chat.title}
              </button>
            ) : (
              <span
                data-testid="ai-chat-title"
                className="min-w-0 truncate px-1 py-0.5 font-medium text-[14px] tracking-tight sm:text-[15px]"
              >
                {chat.title}
              </span>
            )}
            {chat.archived ? (
              <span
                data-testid="ai-chat-archived-badge"
                className="ml-1.5 shrink-0 rounded-[4px] bg-muted px-1.5 py-px font-medium text-[11px] text-muted-foreground"
              >
                Archived
              </span>
            ) : null}
          </h1>
          {sharedBy ? (
            <p
              data-testid="ai-chat-shared-by"
              className="-mt-0.5 truncate px-1 text-[11.5px] text-muted-foreground leading-4"
            >
              Shared by {sharedBy}
            </p>
          ) : null}
        </div>
      )}
      {participants}
      {hasMenu ? (
        <AiChatMenu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          title={chat.title}
          testId="ai-chat-menu"
          trigger={
            <button
              type="button"
              ref={launch.trigger}
              aria-label="Chat options"
              title="Chat options"
              data-testid="ai-chat-menu-button"
              className={cn(
                buttonVariants({ variant: "ghost", size: "icon-sm" }),
                "text-muted-foreground data-popup-open:bg-accent",
              )}
            >
              <Ellipsis />
            </button>
          }
        >
          <AiChatStandardItems chat={chat} viewerCan={viewerCan} onRename={() => setEditing(true)} />
          {extraMenuItems}
          {launch.enabled ? (
            <AiChatMenuItem icon={<Rocket />} testId="ai-chat-menu-create-work-zone" onSelect={launch.open}>
              Create Work Zone
            </AiChatMenuItem>
          ) : null}
          {canInvite ? (
            <AiChatMenuItem
              icon={<UserPlus />}
              testId="ai-chat-menu-invite-transfer"
              onSelect={() => requestAnimationFrame(() => setInviting(true))}
            >
              Invite to a new chat
            </AiChatMenuItem>
          ) : null}
        </AiChatMenu>
      ) : null}
      {launch.dialog}
      {inviting && canInvite ? (
        <TransferDialog
          mode="invite"
          key={chat.id}
          source={{ kind: "conversation", conversationId: chat.id }}
          onClose={() => setInviting(false)}
        />
      ) : null}
      <NewChatLink />
    </header>
  );
}

/** The header of the screen's other states (new chat, loading, unavailable): a plain title. */
export function AiChatPlainHeader({ title }: { title: ReactNode }) {
  return (
    <header
      className="flex h-12 shrink-0 items-center gap-1 px-2 sm:h-14 sm:px-4"
      data-testid="ai-chat-header"
    >
      <BackToChats />
      <h1
        data-testid="ai-chat-title"
        className="min-w-0 flex-1 truncate px-1 font-medium text-[14px] tracking-tight sm:text-[15px]"
      >
        {title}
      </h1>
      <NewChatLink />
    </header>
  );
}

function BackToChats() {
  return (
    <Link
      href="/chat/ai"
      aria-label="All AI chats"
      className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "text-muted-foreground sm:hidden")}
    >
      <ChevronLeft />
    </Link>
  );
}

function NewChatLink() {
  return (
    <Link
      href="/chat/ai/new"
      aria-label="New chat"
      title="New chat"
      data-testid="ai-header-new-chat"
      className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "text-muted-foreground")}
    >
      <SquarePen />
    </Link>
  );
}
