import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationId, Cursor, EntryId, EntryRecord, Page, Storage, TaskId, TaskRecord } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { ApprovalDoc, defineAskFirstTool } from "./approval.ts";
import { BriefDoc, DEFAULT_BRIEF_TIME, nextBriefAt } from "./brief.ts";
import { addDays, dayParts } from "./calendar/time.ts";
import { humanInZone } from "./clock.ts";
import { RemindersDoc } from "./reminders.ts";
import { TRUNCATED_MARKER } from "./reply.ts";
import { failure, text } from "./tool.ts";

export type ActivityStorage = Pick<Storage, "scanEntries" | "scanTasks" | "task" | "submissionByRequest" | "entry">;

export const ACTIVITY_TOOL_NAME = "activity_report";
export const MAX_ACTIVITY_DONE = 30;
export const MAX_ACTIVITY_PENDING = 20;
const ENTRY_SCAN_LIMIT = 4000;
const TASK_SCAN_LIMIT = 2000;
const LIVE_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;
const SKIP_KINDS = new Set(["tether.reminder", "tether.brief", "tether.reply", "pi.generation", "pi.compaction"]);

type TaskRecordAny = TaskRecord<JsonValue, JsonValue, JsonValue>;

type DoneItem = { readonly at: number; readonly seq: number; readonly line: string };
type PendingItem = { readonly order: number; readonly sort: number; readonly line: string };

const flat = (value: string, limit: number) => {
  const cleaned = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
};

const clock = (ms: number, zone: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));

const dayHeading = (ms: number, zone: string) => {
  const { year, day } = dayParts(new Date(ms), zone);
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short" }).format(new Date(ms));
  const monthName = new Intl.DateTimeFormat("en-GB", { timeZone: zone, month: "short" }).format(new Date(ms));
  return `${weekday}, ${day} ${monthName} ${year}`;
};

const asObject = (value: unknown): Record<string, JsonValue> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, JsonValue>) : undefined;

const field = (value: unknown, key: string): unknown => asObject(value)?.[key];
const stringField = (value: unknown, key: string): string | undefined => {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
};
const numberField = (value: unknown, key: string): number | undefined => {
  const found = field(value, key);
  return typeof found === "number" ? found : undefined;
};

async function scanPages<T>(
  read: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>,
  limit: number,
  stop?: (items: readonly T[]) => boolean,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: Cursor | undefined;
  while (all.length < limit) {
    const page = await read(cursor);
    all.push(...page.items);
    cursor = page.next;
    if (cursor === undefined || page.items.length === 0) break;
    if (stop !== undefined && stop(page.items)) break;
  }
  return all.slice(0, limit);
}

const entryTime = (entry: EntryRecord): number | undefined => {
  let newest: number | undefined;
  for (const message of entry.model ?? []) {
    const at = (message as { readonly timestamp?: number }).timestamp;
    if (typeof at !== "number") continue;
    if (newest === undefined || at > newest) newest = at;
  }
  return newest;
};

const nothingNewerThan = <T>(timeOf: (item: T) => number | undefined, start: number) => (items: readonly T[]): boolean =>
  items.every((item) => {
    const at = timeOf(item);
    return at !== undefined && at < start;
  });

const toolResultText = (message: ToolResultMessage) =>
  message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

const assistantCalls = (entries: readonly EntryRecord[]): Map<string, ToolCall> => {
  const calls = new Map<string, ToolCall>();
  for (const entry of entries) {
    for (const message of entry.model ?? []) {
      if (message.role !== "assistant") continue;
      for (const block of (message as AssistantMessage).content) {
        if (block.type === "toolCall") calls.set(block.id, block);
      }
    }
  }
  return calls;
};

const failedSuffix = (output: string) => {
  const reason = flat(output, 100);
  return reason === "" ? " (failed)" : ` (failed: ${reason})`;
};

function describeTool(name: string, args: unknown, output: string, isError: boolean): string {
  const arg = (key: string) => stringField(args, key);
  const fail = (label: string) => `${label}${failedSuffix(output)}`;
  switch (name) {
    case ACTIVITY_TOOL_NAME:
      return isError ? fail("Could not check activity") : "Checked activity and pending work";
    case "time_now":
      return isError ? fail("Could not check the time") : "Checked the time";
    case "reminder_set": {
      const body = flat(arg("text") ?? "", 120);
      if (isError) return fail(`Could not set reminder${body ? ` "${body}"` : ""}`);
      return body === "" ? "Set reminder" : `Set reminder: "${body}"`;
    }
    case "reminder_list":
      return isError ? fail("Could not list reminders") : "Checked pending reminders";
    case "reminder_cancel": {
      const id = arg("id") ?? "";
      return isError ? fail(`Could not cancel reminder ${id}`) : `Cancelled reminder ${id}`;
    }
    case "brief_set": {
      const time = arg("time") ?? "";
      return isError ? fail(`Could not set the morning brief for ${time}`) : `Set the morning brief for ${time}`;
    }
    case "brief_off":
      return isError ? fail("Could not stop the morning brief") : "Stopped the morning brief";
    case "text_owner": {
      const body = flat(arg("text") ?? "", 160);
      return isError ? fail(`Could not text you${body ? `: ${body}` : ""}`) : `Texted you: ${body}`;
    }
    case "web_search": {
      const query = flat(arg("query") ?? "", 100);
      return isError ? fail(`Web search for "${query}"`) : `Searched the web for "${query}"`;
    }
    case "web_read": {
      const url = flat(arg("url") ?? "", 140);
      return isError ? fail(`Could not read ${url}`) : `Read ${url}`;
    }
    case "email_search": {
      const query = flat(arg("query") ?? "", 100);
      return isError ? fail(`Gmail search for "${query}"`) : `Searched Gmail for "${query}"`;
    }
    case "email_read": {
      const id = flat(arg("id") ?? "", 80);
      return isError ? fail(`Could not read email ${id}`) : `Read email ${id}`;
    }
    case "email_draft": {
      const to = flat(arg("to") ?? "", 80);
      const subject = flat(arg("subject") ?? "", 100);
      return isError ? fail(`Could not draft email to ${to}`) : `Drafted email to ${to}: ${subject}`;
    }
    case "email_send": {
      const to = flat(arg("to") ?? "", 80);
      const subject = flat(arg("subject") ?? "", 100);
      return isError ? fail(`Could not send email to ${to}`) : `Sent email to ${to}: ${subject}`;
    }
    case "calendar_list": {
      const from = arg("from") ?? "";
      const to = arg("to") ?? "";
      return isError ? fail("Could not read the calendar") : `Checked the calendar from ${from} to ${to}`;
    }
    case "calendar_create": {
      const title = flat(arg("title") ?? "", 100);
      const start = arg("start") ?? "";
      return isError ? fail(`Could not create event "${title}"`) : `Created event "${title}" for ${start}`;
    }
    case "calendar_invite": {
      const title = flat(arg("title") ?? "", 100);
      const start = arg("start") ?? "";
      return isError ? fail(`Could not invite guests to "${title}"`) : `Invited guests to "${title}" for ${start}`;
    }
    case "contacts_find": {
      const query = flat(arg("query") ?? "", 80);
      return isError ? fail(`Could not look up contact "${query}"`) : `Looked up contact "${query}"`;
    }
    case "contacts_add": {
      const person = flat(arg("name") ?? "", 80);
      return isError ? fail(`Could not save contact "${person}"`) : `Saved contact ${person}`;
    }
    case "memory_save": {
      const note = flat(arg("note") ?? "", 120);
      return isError ? fail("Could not save a memory note") : `Saved memory note: ${note}`;
    }
    case "memory_forget": {
      const id = arg("id") ?? "";
      return isError ? fail(`Could not forget note ${id}`) : `Forgot memory note ${id}`;
    }
    case "location_request":
      return isError ? fail("Could not ask for your location") : "Asked you to share your location";
    case "location_last":
      return isError ? fail("Could not check your location") : "Checked your last location";
    case "places_nearby": {
      const query = flat(arg("query") ?? "", 80);
      const near = arg("near");
      return isError ? fail(`Could not find places for "${query}"`) : `Looked up places for "${query}"${near ? ` near ${flat(near, 80)}` : " near you"}`;
    }
    case "fleet_request": {
      const request = flat(arg("text") ?? "", 120);
      return isError ? fail("Could not send the fleet request") : `Sent fleet request: ${request}`;
    }
    case "computer_run": {
      const command = flat(arg("command") ?? "", 100);
      return isError ? fail(`Computer command failed: ${command}`) : `Ran computer command: ${command}`;
    }
    case "computer_write": {
      const path = flat(arg("path") ?? "", 100);
      return isError ? fail(`Could not write ${path}`) : `Wrote computer file ${path}`;
    }
    case "computer_read": {
      const path = flat(arg("path") ?? "", 100);
      return isError ? fail(`Could not read ${path}`) : `Read computer file ${path}`;
    }
    default:
      return isError ? fail(`Tool ${name} failed`) : `Ran tool ${name}`;
  }
}

async function answerText(storage: ActivityStorage, conversationId: ConversationId, id: EntryId, context: Context): Promise<string | undefined> {
  const found = await storage.entry(conversationId, id, context);
  const last = (found?.entry.model ?? []).findLast((message) => message.role === "assistant");
  if (last?.role !== "assistant") return undefined;
  const joined = (last as AssistantMessage).content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
  if (joined === "") return undefined;
  return last.stopReason === "length" ? `${joined}\n\n${TRUNCATED_MARKER}` : joined;
}

async function replySentText(storage: ActivityStorage, record: TaskRecordAny, context: Context): Promise<string | undefined> {
  const notice = field(record.input, "notice");
  if (typeof notice === "string") return notice === "" ? undefined : notice;
  const inbound = field(record.input, "inbound");
  if (typeof inbound !== "string") return undefined;
  const run = numberField(record.input, "run") ?? 0;
  const submission = await storage.submissionByRequest(record.conversationId, `${inbound}:${run}`, context);
  if (submission === undefined || submission.type !== "input" || submission.status !== "done") return undefined;
  return answerText(storage, record.conversationId, submission.answer, context);
}

async function collectScope(storage: ActivityStorage, taskId: TaskId, context: Context): Promise<{ ids: Set<string>; owners: Set<string> }> {
  const ids = new Set<string>();
  const owners = new Set<string>();
  let current: TaskId | undefined = taskId;
  while (current !== undefined && !ids.has(String(current))) {
    ids.add(String(current));
    const record = await storage.task(current, context);
    const owner = record?.owner;
    if (owner !== undefined) owners.add(String(owner));
    current = owner;
  }
  return { ids, owners };
}

function taskToolName(record: TaskRecordAny, calls: ReadonlyMap<string, ToolCall>): string | undefined {
  const kind = stringField(record.input, "kind");
  if (kind === "nested") return stringField(field(record.input, "call"), "name");
  const callId = stringField(record.input, "callId");
  return callId === undefined ? undefined : calls.get(callId)?.name;
}

function liveTaskLine(record: TaskRecordAny, calls: ReadonlyMap<string, ToolCall>): string {
  const status = record.state.status;
  if (record.kind === "pi.tool") {
    const toolName = taskToolName(record, calls) ?? "tool";
    return `Background job: ${toolName} tool is ${status}`;
  }
  return `Background job: ${record.kind} is ${status}`;
}

function approvalTaskId(key: string): string {
  const at = key.indexOf(":");
  return at < 0 ? key : key.slice(0, at);
}

export async function buildActivityReport(options: {
  readonly storage: ActivityStorage;
  readonly conversationId: ConversationId;
  readonly taskId: TaskId;
  readonly now: number;
  readonly timeZone: string;
  readonly approval: { readonly items: readonly { readonly key: string; readonly summary: string; readonly status: string }[] } | undefined;
  readonly reminders: { readonly items: readonly { readonly id: string; readonly text: string; readonly at: number }[] } | undefined;
  readonly brief: { readonly time: string | null } | undefined;
  readonly context: Context;
}): Promise<string> {
  const { storage, conversationId, now, timeZone, context } = options;
  const start = addDays(new Date(now), timeZone, 0).getTime();
  const end = addDays(new Date(now), timeZone, 1).getTime();

  const entries = await scanPages(
    (cursor) => storage.scanEntries({ conversationId, order: "descending" }, 200, cursor, context),
    ENTRY_SCAN_LIMIT,
    nothingNewerThan(entryTime, start),
  );
  const recent = [...entries].reverse();
  const calls = assistantCalls(recent);
  const done: DoneItem[] = [];
  let seq = 0;

  for (const entry of recent) {
    for (const message of entry.model ?? []) {
      if (message.role !== "toolResult") continue;
      const result = message as ToolResultMessage;
      if (result.timestamp < start || result.timestamp >= end || result.timestamp > now) continue;
      const call = calls.get(result.toolCallId);
      done.push({
        at: result.timestamp,
        seq: seq++,
        line: describeTool(result.toolName, call?.arguments, toolResultText(result), result.isError),
      });
    }
  }

  const replies = await scanPages(
    (cursor) => storage.scanTasks({ conversationId, kind: "tether.reply", status: "terminal", order: "descending" }, 100, cursor, context),
    TASK_SCAN_LIMIT,
    nothingNewerThan((record) => record.endedAt, start),
  );
  for (const record of [...replies].reverse()) {
    const at = record.endedAt;
    if (at === undefined || at < start || at >= end || at > now) continue;
    if (record.state.status !== "terminal" || record.state.outcome.status !== "completed") continue;
    const sent = await replySentText(storage, record, context);
    if (sent === undefined) continue;
    done.push({ at, seq: seq++, line: `Texted you: ${flat(sent, 180)}` });
  }

  done.sort((a, b) => a.at - b.at || a.seq - b.seq);
  const pending: PendingItem[] = [];

  const approvalItems = (options.approval?.items ?? []).filter((item) => item.status === "pending");
  const approvalTaskIds = new Set(approvalItems.map((item) => approvalTaskId(item.key)));
  for (const [index, item] of approvalItems.entries()) {
    pending.push({ order: 3, sort: index, line: `Waiting for YES: ${flat(item.summary, 220)}` });
  }

  const reminderItems = [...(options.reminders?.items ?? [])].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  for (const item of reminderItems) {
    pending.push({
      order: 1,
      sort: item.at,
      line: `Reminder ${item.id}: ${humanInZone(item.at, timeZone)} (${timeZone}) - ${flat(item.text, 200)}`,
    });
  }

  const briefTime = options.brief === undefined ? DEFAULT_BRIEF_TIME : options.brief.time;
  if (briefTime !== null) {
    const next = nextBriefAt(now, briefTime, timeZone);
    pending.push({
      order: 2,
      sort: next,
      line: `Morning brief: daily at ${briefTime} (${timeZone}), next ${humanInZone(next, timeZone)}`,
    });
  }

  const scope = await collectScope(storage, options.taskId, context);
  const liveById = new Map<string, TaskRecordAny>();
  for (const status of LIVE_STATUSES) {
    const records = await scanPages(
      (cursor) => storage.scanTasks({ conversationId, status, order: "ascending" }, 100, cursor, context),
      500,
    );
    for (const record of records) liveById.set(String(record.id), record);
  }
  for (const record of liveById.values()) {
    const id = String(record.id);
    const owner = record.owner === undefined ? undefined : String(record.owner);
    if (scope.ids.has(id) || (owner !== undefined && scope.owners.has(owner))) continue;
    if (SKIP_KINDS.has(record.kind)) continue;
    if (approvalTaskIds.has(id)) continue;
    pending.push({ order: 4, sort: Number(record.id), line: liveTaskLine(record, calls) });
  }

  pending.sort((a, b) => a.order - b.order || a.sort - b.sort || a.line.localeCompare(b.line));

  const lines: string[] = [`Done today (${dayHeading(now, timeZone)}):`];
  if (done.length === 0) lines.push("- Nothing yet today.");
  else {
    for (const item of done.slice(0, MAX_ACTIVITY_DONE)) lines.push(`- ${clock(item.at, timeZone)} ${item.line}`);
    if (done.length > MAX_ACTIVITY_DONE) lines.push(`- ... and ${done.length - MAX_ACTIVITY_DONE} more action(s).`);
  }
  lines.push("Pending:");
  if (pending.length === 0) lines.push("- Nothing pending.");
  else {
    for (const item of pending.slice(0, MAX_ACTIVITY_PENDING)) lines.push(`- ${item.line}`);
    if (pending.length > MAX_ACTIVITY_PENDING) lines.push(`- ... and ${pending.length - MAX_ACTIVITY_PENDING} more pending item(s).`);
  }
  return lines.join("\n");
}

export function activityTool(options: { readonly storage?: ActivityStorage; readonly timeZone: string }) {
  return defineAskFirstTool({
    name: ACTIVITY_TOOL_NAME,
    askFirst: false,
    description:
      "Show what Tether did today (tools run, texts sent, drafts made) and what is still pending (reminders, routines, background jobs, and questions waiting for a yes). Use it when the owner asks what Tether did today or what is pending.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, api, context) => {
      if (options.storage === undefined) return failure("The activity report is not available.");
      const [approval, reminders, brief] = await Promise.all([
        api.snapshot(ApprovalDoc, context),
        api.snapshot(RemindersDoc, context),
        api.snapshot(BriefDoc, context),
      ]);
      const report = await buildActivityReport({
        storage: options.storage,
        conversationId: api.conversationId,
        taskId: api.taskId,
        now: api.now(),
        timeZone: options.timeZone,
        approval,
        reminders,
        brief,
        context,
      });
      return text(report);
    },
  });
}
