import { arr, obj, opt, oneOf, str } from "@earendil-works/pi-schema";
import { defineDoc, defineTask, type Task } from "@earendil-works/pi-durable";
import { defineAskFirstTool } from "./approval.ts";
import { addDays, isoDay, parseWhen } from "./calendar/time.ts";
import { TIME_PATTERN } from "./clock.ts";
import { StateDoc } from "./docs.ts";
import type { Log } from "./log.ts";
import { OwnerDoc } from "./owner.ts";
import { parseInstant } from "./reminders.ts";
import type { ReplyInput, ReplyState } from "./reply.ts";
import { failure, text } from "./tool.ts";

export type Routine = {
  id: string;
  instruction: string;
  days: number[];
  time: string;
  at: number;
  call: string;
};

export type Routines = {
  next: number;
  items: Routine[];
};

export type RoutineInput = {
  id: string;
  instruction: string;
  days: number[];
  time: string;
  at: number;
};

export type RoutineState = { phase: "wait"; at: number; run: number };

export const ROUTINE_LIMIT = 20;
export const ROUTINE_CHARS = 500;
export const ROUTINE_LATE_MS = 3 * 3_600_000;
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export const FREQUENCIES = ["daily", "weekdays", "weekly"] as const;

export const RoutinesDoc = defineDoc<Routines>({
  kind: "tether.routines",
  version: 1,
  scope: "session",
  initial: () => ({ next: 1, items: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export type RoutineTask = Task<RoutineInput, RoutineState, null, object>;

export function nextRunAt(after: number, days: readonly number[], time: string, zone: string): number {
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = isoDay(addDays(new Date(after), zone, offset), zone);
    if (!days.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) continue;
    const at = parseWhen(`${day}T${time}`, zone)?.date.getTime();
    if (at !== undefined && at > after) return at;
  }
  throw new Error(`no routine time after ${after} for ${time}`);
}

export function scheduleOf(days: readonly number[], time: string, zone: string): string {
  const every =
    days.length === 7
      ? "every day"
      : days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day))
        ? "every weekday"
        : `every ${days.map((day) => WEEKDAYS[day] ?? "").join(", ")}`;
  return `${every} at ${time} (${zone})`;
}

const clockInZone = (ms: number, zone: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));

function daysOf(frequency: string | undefined, days: readonly string[] | undefined): number[] | undefined {
  if (days && days.length > 0) return [...new Set(days.map((day) => WEEKDAYS.indexOf(day as (typeof WEEKDAYS)[number])))].sort((a, b) => a - b);
  if (frequency === "weekly") return undefined;
  if (frequency === "weekdays") return [1, 2, 3, 4, 5];
  return [0, 1, 2, 3, 4, 5, 6];
}

export function createRoutineTask(options: { reply: Task<ReplyInput, ReplyState, null, object>; log: Log; timeZone: string }): RoutineTask {
  const { reply, log, timeZone } = options;
  return defineTask<RoutineInput, RoutineState, null>({
    name: "tether.routine",
    version: 1,
    initial: (input) => ({ phase: "wait", at: input.at, run: 0 }),
    phases: {
      wait: async (task, runtime, context) => {
        const { id, instruction, days, time } = task.input;
        const { at, run } = task.state.checkpoint;
        const live = await runtime.snapshot(RoutinesDoc, context);
        if (!live?.items.some((item) => item.id === id)) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", reason: "cancelled" } }), context);
          return;
        }
        if (runtime.now() < at) {
          await runtime.sleepUntil(at, { phase: "wait", at, run }, context);
          return;
        }
        const until = nextRunAt(runtime.now(), days, time, timeZone);
        let skipped: string | undefined;
        await runtime.commit(async (tx) => {
          const routines = await tx.doc(RoutinesDoc);
          const item = routines.items.find((entry) => entry.id === id);
          if (!item) return { status: "terminal", outcome: { status: "aborted", reason: "cancelled" } };
          item.at = until;
          const owner = await tx.doc(OwnerDoc);
          if ((await tx.doc(StateDoc)).stopped) skipped = "stopped";
          else if (runtime.now() - at > ROUTINE_LATE_MS) skipped = "late";
          else if (owner.space === null) skipped = "no_space";
          else {
            const input: ReplyInput = { space: owner.space, inbound: `routine:${id}`, prompt: instruction, notice: null, run };
            await tx.createTask(reply, input, { ownership: { kind: "conversation" }, conversationId: runtime.conversationId });
          }
          return { status: "sleeping", until, checkpoint: { phase: "wait", at: until, run: run + 1 } };
        }, context);
        if (skipped === undefined) log("routine_run", { id, run, at });
        else log("routine_skipped", { id, run, reason: skipped });
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

export function routineTools(options: { task: RoutineTask; timeZone: string }) {
  const { task, timeZone } = options;

  const set = defineAskFirstTool({
    name: "routine_set",
    askFirst: false,
    description: `Set a routine: an instruction Tether runs on a schedule and texts the owner the answer of. Give exactly one of \`time\` (24-hour HH:MM in the owner's time zone, ${timeZone}) or \`at\` (ISO 8601 with a UTC offset, for example 2026-10-24T09:00:00+05:30, for the first run). Give how often it runs too: daily, weekdays (Monday to Friday), or weekly with the days it runs on.`,
    parameters: obj({
      instruction: str({ minLength: 1, maxLength: ROUTINE_CHARS }),
      time: opt(str({ pattern: TIME_PATTERN })),
      at: opt(str({ minLength: 1, maxLength: 64 })),
      frequency: opt(oneOf(FREQUENCIES)),
      days: opt(arr(oneOf(WEEKDAYS))),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      if ((args.time === undefined) === (args.at === undefined)) return failure("Give exactly one of time or at.");
      const days = daysOf(args.frequency, args.days);
      if (!days) return failure("A weekly routine needs the days it runs on, like mon and fri.");
      const now = api.now();
      let time: string;
      let at: number;
      if (args.at !== undefined) {
        const instant = parseInstant(args.at);
        if (instant === undefined) return failure("at must be ISO 8601 with a UTC offset, like 2026-10-24T09:00:00+05:30.");
        if (instant <= now) return failure("That time has already passed.");
        at = instant;
        time = clockInZone(instant, timeZone);
      } else {
        time = args.time ?? "";
        at = nextRunAt(now, days, time, timeZone);
      }
      const outcome = await api.commit(async (tx) => {
        const owner = await tx.doc(OwnerDoc);
        const routines = await tx.doc(RoutinesDoc);
        const prior = routines.items.find((item) => item.call === api.callId);
        if (prior) return prior;
        if (owner.space === null) return "no_space" as const;
        if (routines.items.length >= ROUTINE_LIMIT) return "full" as const;
        const item: Routine = { id: `rt${routines.next}`, instruction: args.instruction, days, time, at, call: api.callId };
        routines.next += 1;
        routines.items.push(item);
        const input: RoutineInput = { id: item.id, instruction: item.instruction, days: item.days, time: item.time, at: item.at };
        await tx.createTask(task, input, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true });
        return item;
      }, context);
      if (outcome === "no_space") return failure("No chat to text yet. The owner has to message first.");
      if (outcome === "full") return failure(`Too many routines (${ROUTINE_LIMIT}). Cancel one first.`);
      return text(`Routine ${outcome.id} set: ${scheduleOf(outcome.days, outcome.time, timeZone)}. It runs: ${outcome.instruction}`);
    },
  });

  const list = defineAskFirstTool({
    name: "routine_list",
    askFirst: false,
    description: "List the routines Tether runs on a schedule, with their ids, their schedules and what they do.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, api, context) => {
      const routines = await api.snapshot(RoutinesDoc, context);
      const items = [...(routines?.items ?? [])].sort((a, b) => a.at - b.at);
      if (items.length === 0) return text("No routines.");
      return text(items.map((item) => `${item.id}: ${scheduleOf(item.days, item.time, timeZone)} - ${item.instruction}`).join("\n"));
    },
  });

  const cancel = defineAskFirstTool({
    name: "routine_cancel",
    askFirst: false,
    description: "Cancel one routine by its id, as shown by routine_list. It runs no more.",
    parameters: obj({ id: str({ minLength: 1 }) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const removed = await api.commit(async (tx) => {
        const routines = await tx.doc(RoutinesDoc);
        const index = routines.items.findIndex((item) => item.id === args.id);
        if (index < 0) return false;
        routines.items.splice(index, 1);
        return true;
      }, context);
      return removed ? text(`Cancelled ${args.id}.`) : failure(`No routine ${args.id}.`);
    },
  });

  return [set, list, cancel];
}
