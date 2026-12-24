import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Cursor, EntryRecord, Page, TaskRecord } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { buildActivityReport, type ActivityStorage } from "../src/activity.ts";
import { ApprovalDoc, defineAskFirstTool } from "../src/approval.ts";
import type { EmailBackend, EmailMessage, NewEmail } from "../src/email/types.ts";
import { text } from "../src/tool.ts";
import { SPACE, call, inbound, say } from "./helpers.ts";
import { Rig } from "./rig.ts";

const opts = { timeout: 30000 };
const NOW = Date.UTC(2026, 9, 24, 3, 30);

const fetcher = async () =>
  new Response(
    JSON.stringify({
      results: [{ title: "Kombucha", url: "https://tea.test/kombucha", text: "Fermented tea.", publishedDate: "2026-10-01T00:00:00.000Z" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

class FakeEmail implements EmailBackend {
  readonly source = "google" as const;
  drafts: NewEmail[] = [];
  async search() {
    return [];
  }
  async read(): Promise<EmailMessage> {
    throw new Error("no mail");
  }
  async draft(email: NewEmail) {
    this.drafts.push(email);
  }
  async send() {}
}

const seedQuestion = defineAskFirstTool({
  name: "seed_question",
  askFirst: false,
  description: "Seed one pending approval for a test.",
  parameters: obj({}),
  replay: "safe",
  execute: async (_args, api, context) => {
    await api.commit(async (tx) => {
      const doc = await tx.doc(ApprovalDoc);
      doc.items.push({
        key: "999:call_seed",
        summary: "Send an email to bob@example.test — Lunch.",
        space: SPACE,
        expiresAt: api.now() + 3_600_000,
        asked: true,
        status: "pending",
      });
    }, context);
    return text("Question pending.");
  },
});

describe("activity report", () => {
  let rig: Rig;
  beforeEach(async () => {
    rig = new Rig();
    await rig.open();
  });
  afterEach(() => rig.close());

  it("answers what Tether did today and what is pending from the transcript and tasks", opts, async () => {
    const email = new FakeEmail();
    rig.model.enqueue(
      call("reminder_set", { text: "call mum", inMinutes: 120 }),
      say("Set."),
      call("web_search", { query: "kombucha" }),
      say("Found it."),
      call("email_draft", { to: "asha@example.test", subject: "Lunch", body: "Noon works." }),
      say("Drafted."),
      call("seed_question", {}),
      say("Seeded."),
      call("activity_report", {}),
      say("Reported."),
      call("activity_report", {}),
      say("Still open."),
    );
    await rig.boot({ now: () => NOW, searchApiKey: "exa-key", fetch: fetcher, email: { backend: email, timezone: "Asia/Kolkata" }, tools: [seedQuestion] });
    rig.channel.push(inbound("m1", "remind me to call mum in two hours"));
    await rig.channel.sentCount(1);
    rig.channel.push(inbound("m2", "search kombucha"));
    await rig.channel.sentCount(2);
    rig.channel.push(inbound("m3", "draft lunch email to asha"));
    await rig.channel.sentCount(3);
    assert.equal(email.drafts.length, 1);
    rig.channel.push(inbound("m4", "make a pending question"));
    await rig.channel.sentCount(4);
    rig.channel.push(inbound("m5", "what did you do today?"));
    await rig.channel.sentCount(5);

    const request = rig.model.requests.at(-1);
    const toolMessage = request?.messages.findLast((message) => message.role === "tool");
    const report = String(toolMessage?.content ?? "");
    assert.match(report, /^Done today \(Sat, 24 Oct 2026\):/);
    assert.match(report, /Set reminder: "call mum"/);
    assert.match(report, /Searched the web for "kombucha"/);
    assert.match(report, /Drafted email to asha@example\.test: Lunch/);
    assert.match(report, /Texted you: Set\./);
    assert.match(report, /Texted you: Found it\./);
    assert.match(report, /Texted you: Drafted\./);
    assert.match(report, /Pending:\n/);
    assert.match(report, /Reminder r1: Sat, 24 Oct 2026, 11:00 \(Asia\/Kolkata\) - call mum/);
    assert.match(report, /Morning brief: daily at 08:00 \(Asia\/Kolkata\)/);
    assert.match(report, /Waiting for YES: Send an email to bob@example\.test — Lunch\./);
    assert.equal(rig.texts().at(-1), "Reported.");

    rig.channel.push(inbound("m6", "what is pending?"));
    await rig.channel.sentCount(6);
    const pendingRequest = rig.model.requests.at(-1);
    const pendingMessage = pendingRequest?.messages.findLast((message) => message.role === "tool");
    const pendingReport = String(pendingMessage?.content ?? "");
    assert.match(pendingReport, /Pending:\n/);
    assert.match(pendingReport, /Reminder r1: Sat, 24 Oct 2026, 11:00 \(Asia\/Kolkata\) - call mum/);
    assert.match(pendingReport, /Morning brief: daily at 08:00 \(Asia\/Kolkata\)/);
    assert.match(pendingReport, /Waiting for YES: Send an email to bob@example\.test — Lunch\./);
    assert.equal(rig.texts().at(-1), "Still open.");
  });
});

const ZONE = "Asia/Kolkata";
const START = Date.UTC(2026, 9, 23, 18, 30);

const entryAt = (id: number, at: number): EntryRecord => ({
  id: id as EntryRecord["id"],
  conversationId: 1 as EntryRecord["conversationId"],
  kind: "pi.toolResult",
  model: [{ role: "toolResult", toolCallId: `call${id}`, toolName: "time_now", content: [], isError: false, timestamp: at }],
});

const entryPage = (entries: EntryRecord[], cursor: Cursor | undefined): Page<EntryRecord, Cursor> => {
  const after = cursor?.after;
  const start = typeof after === "number" ? entries.findIndex((entry) => entry.id === after) + 1 : 0;
  const items = entries.slice(start, start + 2);
  const last = items.at(-1)?.id;
  return last === undefined ? { items } : { items, next: { after: last } };
};

const taskPage = (tasks: TaskRecord<JsonValue, JsonValue, JsonValue>[], cursor: Cursor | undefined): Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor> => {
  const after = cursor?.after;
  const start = typeof after === "number" ? tasks.findIndex((task) => task.id === after) + 1 : 0;
  const items = tasks.slice(start, start + 2);
  const last = items.at(-1)?.id;
  return last === undefined ? { items } : { items, next: { after: last } };
};

describe("activity report scans", () => {
  it("stops paging once a page holds nothing newer than the start of today", async () => {
    const entries = [entryAt(30, NOW), entryAt(20, NOW - 1000), entryAt(10, START - 60_000), entryAt(5, START - 120_000)];
    const tasks: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
    let entryPages = 0;
    let replyPages = 0;
    const storage: ActivityStorage = {
      scanEntries: async (_query, _limit, cursor, _context) => {
        entryPages += 1;
        return entryPage(entries, cursor);
      },
      scanTasks: async (query, _limit, cursor, _context) => {
        if (query.kind === "tether.reply") replyPages += 1;
        return taskPage(tasks, cursor);
      },
      task: async () => undefined,
      submissionByRequest: async () => undefined,
      entry: async () => undefined,
    };
    const report = await buildActivityReport({
      storage,
      conversationId: 1 as never,
      taskId: 1 as never,
      now: NOW,
      timeZone: ZONE,
      approval: undefined,
      reminders: undefined,
      brief: undefined,
      context: {} as Context,
    });
    assert.match(report, /Checked the time/);
    assert.equal(entryPages, 2, "it stops after the page that reaches the start of today");
    assert.equal(replyPages, 1);
  });
});
