"use client";

import type { PersonalRepo, WorkProjectDetail } from "@ocw/contracts";
import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useWorkProjects } from "@/lib/work-project-queries";
import { useDeleteWorkProject, useRemoveFolder } from "@/lib/work-project-removal-queries";

/** ADR-0132: what deleting takes away, and that no file is touched. */
export const DELETE_COPY = {
  section: "Delete",
  action: "Delete project",
  hint: "Removes it from Tandem for everyone in it. The files stay on the computer.",
  title: (name: string) => `Delete ${name}?`,
  body: "It disappears from Tandem for everyone in it. The folders and their files stay where they are. On your computers its sessions are archived, and you can add the folder again. Folders on other people's computers are only unlinked.",
  noFolders: "It disappears from Tandem for everyone in it.",
  done: (name: string) => `${name} deleted`,
  removeAction: "Remove",
  removeTitle: (name: string) => `Remove ${name} from Tandem?`,
  removeBody: (device: string) =>
    `The folder and its files stay on ${device}. Its sessions are archived, and anyone you shared it with loses access. You can add it again later.`,
  removeConfirm: "Remove folder",
  removed: (name: string) => `${name} removed from Tandem`,
} as const;

/** A destructive confirmation: Cancel holds the focus, and nothing closes it while the request runs. */
export function ConfirmDelete({
  open,
  title,
  body,
  confirm,
  pending,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  body: string;
  confirm: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !pending && onCancel()}>
      <DialogContent data-testid="confirm-delete-dialog" className="sm:max-w-md" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle className="break-words">{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            disabled={pending}
            className="max-md:h-11"
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={pending}
            data-testid="confirm-delete"
            className="max-md:h-11"
            onClick={onConfirm}
          >
            {pending ? <Spinner /> : <Trash2 />} {confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "Delete {project}?": afterwards the page goes to Projects, since the project's own page is gone. */
export function DeleteProjectDialog({
  project,
  open,
  onClose,
}: {
  project: Pick<WorkProjectDetail, "id" | "name" | "repos">;
  open: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const del = useDeleteWorkProject(project.id);
  return (
    <ConfirmDelete
      open={open}
      title={DELETE_COPY.title(project.name)}
      body={project.repos.length > 0 ? DELETE_COPY.body : DELETE_COPY.noFolders}
      confirm={DELETE_COPY.action}
      pending={del.isPending}
      onCancel={onClose}
      onConfirm={() =>
        del.mutate(undefined, {
          onSuccess: () => {
            toast.success(DELETE_COPY.done(project.name));
            router.replace("/work-zone/projects");
          },
          onError: (err) => {
            onClose();
            toast.error(errorMessage(err));
          },
        })
      }
    />
  );
}

/** "Remove {folder} from OCW?" for a folder of the viewer's own computer outside any team project. */
export function RemoveFolderDialog({
  projectId,
  onClose,
}: {
  projectId: string | null;
  onClose: () => void;
}) {
  const repo = useWorkProjects().data?.personalRepos.find((r) => r.projectId === projectId);
  // The row leaves the list as soon as it is removed: the dialog then has nothing to show and closes.
  return repo ? <RemoveFolder key={repo.projectId} repo={repo} onClose={onClose} /> : null;
}

function RemoveFolder({ repo, onClose }: { repo: PersonalRepo; onClose: () => void }) {
  const remove = useRemoveFolder(repo.projectId);
  return (
    <ConfirmDelete
      open
      title={DELETE_COPY.removeTitle(repo.name)}
      body={DELETE_COPY.removeBody(repo.deviceName)}
      confirm={DELETE_COPY.removeConfirm}
      pending={remove.isPending}
      onCancel={onClose}
      onConfirm={() =>
        remove.mutate(undefined, {
          onSuccess: () => toast.success(DELETE_COPY.removed(repo.name)),
          onError: (err) => toast.error(errorMessage(err)),
          onSettled: onClose,
        })
      }
    />
  );
}
