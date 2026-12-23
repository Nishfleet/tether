import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { defineDoc } from "@earendil-works/pi-durable";
import { defineAskFirstTool } from "./approval.ts";
import { parseWhen } from "./calendar/time.ts";
import { humanInZone, isoInZone } from "./clock.ts";
import { failure, text } from "./tool.ts";

export type Followup = {
  id: string;
  text: string;
  due: number | null;
  match: string | null;
  alerted: boolean;
  skip: string | null;
  call: string;
};

export type Followups = {
  next: number;
  items: Followup[];
};

export const FOLLOWUP_LIMIT = 100;
export const FOLLOWUP_CHARS = 300;
export const FOLLOWUP_MATCH_CHARS = 200;
export const MAX_MINUTES = 525600;

export const FollowupsDoc = defineDoc<Followups>({
  kind: "tether.followups",
  version: 1,
  scope: "session",
  initial: () => ({ next: 1, items: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

function parseDue(value: string, timeZone: string): number | undefined {
  const parsed = parseWhen(value, timeZone);
  return parsed ? parsed.date.getTime() : undefined;
}

function dueLabel(item: Followup, timeZone: string): string {
  return item.due === null ? "no deadline" : `due ${humanInZone(item.due, timeZone)} (${timeZone})`;
}

export function followupTools(options: { timeZone: string }) {
  const { timeZone } = options;

  const add = defineAskFirstTool({
    name: "followup_add",
    askFirst: false,
    description: `Save something the owner is waiting on or a deadline to watch, such as "waiting on the client to approve the proposal". Tether watches new mail and texts the owner when matching mail arrives or the deadline is near. Give text and optionally due (a date/time like 2026-10-24T15:00 in ${timeZone}, or with a UTC offset), match (words to look for in the awaited sender or subject), or inMinutes.`,
    parameters: obj({
      text: str({ minLength: 1, maxLength: FOLLOWUP_CHARS }),
      due: opt(str({ minLength: 1, maxLength: 64 })),
      match: opt(str({ minLength: 1, maxLength: FOLLOWUP_MATCH_CHARS })),
      inMinutes: opt(num({ minimum: 0, maximum: MAX_MINUTES })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      if (args.due !== undefined && args.inMinutes !== undefined) return failure("Give at most one of due or inMinutes.");
      const now = api.now();
      let due: number | null = null;
      if (args.inMinutes !== undefined) due = now + args.inMinutes * 60_000;
      else if (args.due !== undefined) {
        const parsed = parseDue(args.due, timeZone);
        if (parsed === undefined) return failure("due must look like 2026-10-24T15:00 or carry a UTC offset.");
        due = parsed;
      }
      if (due !== null && due <= now) return failure("That deadline has already passed.");
      const outcome = await api.commit(async (tx) => {
        const followups = await tx.doc(FollowupsDoc);
        const prior = followups.items.find((item) => item.call === api.callId);
        if (prior) return prior;
        if (followups.items.length >= FOLLOWUP_LIMIT) return "full" as const;
        const item: Followup = {
          id: `f${followups.next}`,
          text: args.text,
          due: due === null ? null : Math.round(due),
          match: args.match?.trim() || null,
          alerted: false,
          skip: null,
          call: api.callId,
        };
        followups.next += 1;
        followups.items.push(item);
        return item;
      }, context);
      if (outcome === "full") return failure(`Too many follow-ups (${FOLLOWUP_LIMIT}). Cancel one first.`);
      const watch = outcome.match ? ` Watching mail for "${outcome.match}".` : "";
      const deadline = outcome.due === null ? "No deadline." : `Deadline ${humanInZone(outcome.due, timeZone)} (${isoInZone(outcome.due, timeZone)}).`;
      return text(`Follow-up ${outcome.id} saved: ${outcome.text}. ${deadline}${watch}`);
    },
  });

  const list = defineAskFirstTool({
    name: "followup_list",
    askFirst: false,
    description: "List the saved follow-ups and deadlines with their ids, deadlines and mail watch words.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, api, context) => {
      const followups = await api.snapshot(FollowupsDoc, context);
      const items = [...(followups?.items ?? [])].sort((a, b) => (a.due ?? Number.MAX_SAFE_INTEGER) - (b.due ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));
      if (items.length === 0) return text("No saved follow-ups.");
      return text(items.map((item) => `${item.id}: ${item.text} | ${dueLabel(item, timeZone)}${item.match ? ` | watching mail for: ${item.match}` : ""}`).join("\n"));
    },
  });

  const cancel = defineAskFirstTool({
    name: "followup_cancel",
    askFirst: false,
    description: "Cancel one saved follow-up by its id, as shown by followup_list.",
    parameters: obj({ id: str({ minLength: 1, maxLength: 20 }) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const removed = await api.commit(async (tx) => {
        const followups = await tx.doc(FollowupsDoc);
        const index = followups.items.findIndex((item) => item.id === args.id);
        if (index < 0) return false;
        followups.items.splice(index, 1);
        return true;
      }, context);
      return removed ? text(`Cancelled ${args.id}.`) : failure(`No follow-up ${args.id}.`);
    },
  });

  return [add, list, cancel];
}
