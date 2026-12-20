"use client";
import {
  type AutomationModel,
  type ROUTINE_TEMPLATES,
  type RoutineEnrollment,
  type RoutineList,
  RoutineTerms,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { ModelField } from "@/components/automations/model-field";
import { ScheduleBuilder } from "@/components/automations/schedule-builder";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { isApiError } from "@/lib/api";
import {
  browserTimeZone,
  cronToSchedule,
  scheduleToCron,
  useSchedulePreview,
} from "@/lib/automation-queries";
import { currentBackgroundViewer, useBackgroundViewer } from "@/lib/background-viewer";
import { useMe } from "@/lib/queries";
import { routineKey, routineProblem, routineRequest, useEnrollRoutine } from "@/lib/routine-queries";
import { actions, field, stack, touch } from "./review-sheet";

type Template = (typeof ROUTINE_TEMPLATES)[number];
export function RoutineReview({
  agentId,
  agentName,
  template,
  data,
  close,
}: {
  agentId: string;
  agentName: string;
  template: Template;
  data: RoutineList;
  close: (result?: "saved") => void;
}) {
  const me = useMe({ enabled: false }).data,
    qc = useQueryClient(),
    viewer = useBackgroundViewer(),
    id = useId();
  const [instructions, setInstructions] = useState<string>(template.instructions);
  const [schedule, setSchedule] = useState(() =>
    cronToSchedule(template.cron, me?.timeZone ?? browserTimeZone()),
  );
  const [model, setModel] = useState<AutomationModel | null>(null);
  const [delivery, setDelivery] = useState<"same" | "new_chat">("new_chat");
  const [memory, setMemory] = useState(false),
    [notifyDone, setNotify] = useState(false);
  const previous = useRef<RoutineEnrollment | undefined>(undefined);
  const save = useEnrollRoutine(agentId, template.id);
  const cron = scheduleToCron(schedule);
  const preview = useSchedulePreview(cron ? { cron, timeZone: schedule.timeZone } : null);
  const issue = isApiError(save.error) ? save.error : undefined;
  const terms = {
    cron: cron ?? "",
    timeZone: schedule.timeZone,
    instructions,
    delivery,
    sourceScope: memory ? ("memory" as const) : ("workspace" as const),
    notifyDone,
    model,
  };
  const selected = model ?? data.model;
  const allowed =
    !!selected &&
    data.models.some((m) => m.provider === selected.provider && m.modelId === selected.modelId) &&
    (!model || data.modelPerAutomation);
  const basic = RoutineTerms.safeParse(terms);
  const valid = allowed && preview.state === "ok" && basic.success;
  const review = () => void qc.invalidateQueries({ queryKey: routineKey(agentId, viewer) });
  return (
    <form
      className="grid min-w-0 gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || save.isPending) return;
        previous.current = routineRequest(terms, previous.current);
        save.mutate(previous.current, {
          onSuccess: () => {
            if (viewer && currentBackgroundViewer(qc) === viewer) close("saved");
          },
          onError: (err) => {
            if (isApiError(err, 404) || isApiError(err, 403)) review();
          },
        });
      }}
    >
      <p className="text-sm">
        Run as <strong>{agentName}</strong> in a private chat with you.
      </p>
      <label className={stack} htmlFor={`${id}-instructions`}>
        Instructions
        <Textarea
          id={`${id}-instructions`}
          value={instructions}
          maxLength={4000}
          rows={4}
          className="resize-y"
          onChange={(e) => setInstructions(e.target.value)}
        />
      </label>
      <label className={stack}>
        Sources
        <select
          className={field}
          value={memory ? "memory" : "workspace"}
          onChange={(e) => setMemory(e.target.value === "memory")}
        >
          <option value="workspace">Memory and workspace items I can read</option>
          <option value="memory">Memory only</option>
        </select>
      </label>
      <ScheduleBuilder value={schedule} onChange={setSchedule} preview={preview} errors={{}} />
      <label className={stack}>
        Delivery
        <select
          className={field}
          value={delivery}
          onChange={(e) => setDelivery(e.target.value === "same" ? "same" : "new_chat")}
        >
          <option value="new_chat">A new private chat each time</option>
          <option value="same" disabled={!!model}>
            My direct chat with this agent
          </option>
        </select>
      </label>
      {data.modelPerAutomation && delivery === "new_chat" ? (
        <ModelField
          value={model}
          saved={null}
          bot={{ personal: true, model: data.model }}
          targetKind="dm"
          onChange={setModel}
        />
      ) : (
        <p className="text-sm">Model · {data.model?.modelId ?? "Unavailable"}</p>
      )}
      <p className="text-muted-foreground text-xs">
        Each run uses the selected model’s usual rates and usage limits, independently of Pulse. A specific
        model requires a new private chat.
      </p>
      <label className={stack}>
        Notifications
        <select
          className={field}
          value={notifyDone ? "all" : "attention"}
          onChange={(e) => setNotify(e.target.value === "all")}
        >
          <option value="attention">When this needs attention</option>
          <option value="all">Also when a run finishes</option>
        </select>
      </label>
      <div id={id} role="status" className="grid gap-1 text-sm">
        {!allowed
          ? "Choose an allowed model before creating the routine."
          : model && delivery === "same"
            ? "Choose a new private chat for a specific model."
            : !instructions.trim()
              ? "Add instructions."
              : !basic.success && cron
                ? "Remove links, secrets and invisible characters."
                : ""}
        {save.isError ? <span>{routineProblem(issue?.status ?? 0, issue?.code)}</span> : null}
        {issue?.status === 409 ? (
          <Button type="button" variant="outline" className={touch} onClick={review}>
            Review changes
          </Button>
        ) : null}
      </div>
      <div className={actions}>
        <Button className={touch} type="submit" aria-describedby={id} disabled={!valid || save.isPending}>
          {save.isPending ? "Creating…" : "Create routine"}
        </Button>
        <Button className={touch} type="button" variant="ghost" onClick={() => close()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
