import type { AppRole, AppService, AppServiceInput, AppsCall } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import type { PermissionService } from "../organization";
import type { ShareTurn } from "./share-kind";

export interface Apps {
  core: Core;
  perms: PermissionService;
  approvals: ApprovalService;
  /** Null when the installation keeps no files. */
  storage: ObjectStorage | null;
  /** Connected services in apps. That module is built on this one, so it is given afterwards. */
  services?: AppServicePort;
}

/** What `modules/app-services` knows of the services of an app's writer. */
export interface AppServicePort {
  /** For the model: the services, the tools of one, or what some of them take. */
  describe(
    tx: Tx,
    actor: AppActor,
    ask: { service?: string | undefined; tools?: string[] | undefined },
  ): Promise<string>;
  /** Names to ids. `had`: what the app used before, which whoever changes it may keep without having it themselves. */
  resolve(tx: Tx, actor: AppActor, wanted: AppServiceInput[], had: AppService[]): Promise<AppService[]>;
}

/** Who acts: a person, or an agent with that person's rights. */
export interface AppActor {
  organizationId: string;
  userId: string;
  agentId?: string;
  madeBy: "person" | "agent" | "work_zone";
  /** An agent that has read outside content: what it writes may carry it. */
  outside?: boolean;
}

/** Asks its person for a review of an app every night; answers with a sentence for the model. */
export type ReviewAsk = (
  tx: Tx,
  actor: AppActor & { agentId: string },
  turn: ShareTurn,
  call: Extract<AppsCall, { action: "review" }>,
) => Promise<string>;

/** Missing, archived and not shared are one answer. */
export const noApp = () => notFound("This app does not exist or is not shared with you.", "app_not_found");
export const noRow = () => notFound("This row does not exist any more.", "app_row_not_found");
export const noRight = (role: AppRole | string) =>
  new HttpError(
    403,
    "app_read_only",
    role === "view" ? "You can look at this app but not change it." : "You cannot change this.",
  );
/** `problems` are sentences for whoever wrote the request, often an agent. */
export const invalid = (problems: string[], code = "app_invalid") =>
  new HttpError(422, code, problems.join("\n"), { problems });

/** An agent acts, its person answers for it. */
export const auditActor = ({ agentId, userId }: AppActor) =>
  agentId ? { actorKind: "agent" as const, actorId: agentId, agentId, userId } : {};
