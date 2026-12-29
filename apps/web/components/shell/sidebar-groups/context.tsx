"use client";

import type { SidebarArea, SidebarGroup } from "@ocw/contracts";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import {
  type GroupChange,
  moveTarget,
  useChangeSidebarGroups,
  useCreateSidebarGroup,
  useSidebarGroups,
} from "@/lib/sidebar-state";
import { DeleteGroupDialog, GroupNameDialog, GroupPicker } from "./dialogs";

/** A chat as its row knows it: the id is what is stored, the title only names the row's controls. */
export interface GroupedChat {
  id: string;
  title: string;
}

export interface SidebarGroupsApi {
  area: SidebarArea;
  groups: readonly SidebarGroup[];
  /** The group a chat is in, or null. */
  groupOf: (chatId: string) => SidebarGroup | null;
  place: (chatId: string, groupId: string | null) => void;
  /** Opens "Move to group" for a chat. */
  pick: (chat: GroupedChat) => void;
  /** Opens the name dialog of a new group; the chat, when given, goes into it. */
  create: (chat?: GroupedChat) => void;
  rename: (group: SidebarGroup) => void;
  /** Null when the group has nowhere to go in that direction. */
  move: (groupId: string, to: "up" | "down" | { onto: string }) => (() => void) | null;
  /** Deletes a group; one that shows chats asks first. */
  remove: (group: SidebarGroup, empty: boolean) => void;
}

const Context = createContext<SidebarGroupsApi | null>(null);

/** The person's groups of the list around the caller; null where chats cannot be grouped now. */
export const useSidebarGroupsApi = () => useContext(Context);

type Dialog =
  | { kind: "pick"; chat: GroupedChat }
  | { kind: "create"; chat: GroupedChat | undefined }
  | { kind: "rename"; group: SidebarGroup }
  | { kind: "delete"; group: SidebarGroup };

const FAILED: Record<GroupChange["type"], string> = {
  rename: "Couldn't rename the group",
  move: "Couldn't move the group",
  delete: "Couldn't delete the group",
  place: "Couldn't move the chat",
};

const failed = (type: GroupChange["type"]) => ({
  onError: (err: Error) => void toast.error(FAILED[type], { description: errorMessage(err) }),
});

/**
 * Personal groups of one chat list (ADR-0159): the rows and group headers under it act through the context, and its
 * dialogs are mounted once here. Off (no context, so no controls) until the API has answered.
 */
export function SidebarGroupsProvider({
  area,
  agentId = null,
  children,
}: {
  area: SidebarArea;
  agentId?: string | null;
  children: ReactNode;
}) {
  const { groups, available } = useSidebarGroups(area, agentId);
  const { mutate } = useChangeSidebarGroups();
  const creating = useCreateSidebarGroup(area, agentId);
  const [dialog, setDialog] = useState<Dialog | null>(null);

  const api = useMemo((): SidebarGroupsApi => {
    const change = (c: GroupChange) => mutate(c, failed(c.type));
    return {
      area,
      groups,
      groupOf: (chatId) => groups.find((g) => g.conversationIds.includes(chatId)) ?? null,
      place: (chatId, groupId) => change({ type: "place", chatId, groupId }),
      pick: (chat) => setDialog({ kind: "pick", chat }),
      create: (chat) => setDialog({ kind: "create", chat }),
      rename: (group) => setDialog({ kind: "rename", group }),
      move: (id, to) => {
        const target = moveTarget(groups, id, to);
        return target && (() => change({ type: "move", id, ...target }));
      },
      // An empty group holds nothing to lose track of: no question.
      remove: (group, empty) =>
        !empty ? setDialog({ kind: "delete", group }) : change({ type: "delete", id: group.id }),
    };
  }, [area, groups, mutate]);

  const close = () => setDialog(null);
  return (
    <Context.Provider value={available ? api : null}>
      {children}
      {dialog?.kind === "pick" ? (
        <GroupPicker
          chat={dialog.chat}
          groups={groups}
          current={api.groupOf(dialog.chat.id)?.id ?? null}
          onPick={(groupId) => {
            api.place(dialog.chat.id, groupId);
            close();
          }}
          onCreate={() => api.create(dialog.chat)}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === "create" ? (
        <GroupNameDialog
          title="New group"
          description={
            dialog.chat
              ? `“${dialog.chat.title}” goes into it.`
              : "Only you see your groups and what is in them."
          }
          submit="Create group"
          returnTo={dialog.chat?.id}
          onSubmit={(name) => creating.mutateAsync({ name, conversationId: dialog.chat?.id })}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === "rename" ? (
        <GroupNameDialog
          title="Rename group"
          submit="Save"
          initial={dialog.group.name}
          onSubmit={async (name) => mutate({ type: "rename", id: dialog.group.id, name }, failed("rename"))}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <DeleteGroupDialog
          group={dialog.group}
          onDelete={() => {
            mutate({ type: "delete", id: dialog.group.id }, failed("delete"));
            close();
          }}
          onClose={close}
        />
      ) : null}
    </Context.Provider>
  );
}
