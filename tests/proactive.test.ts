import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { STOPPED_TEXT } from "../src/app.ts";
import type { CalendarBackend, CalendarEvent, CalendarWatch } from "../src/calendar/types.ts";
import type { EmailBackend, EmailSummary, EmailWatch } from "../src/email/types.ts";
import { FakeClock } from "./clock.ts";
import { budget, call, FakeChannel, inbound, say, type Reply } from "./helpers.ts";
import { Rig } from "./rig.ts";

const opts = { timeout: 30000 };
const ZONE = "Asia/Kolkata";
const MIN = 60_000;
const at = (iso: string) => Date.parse(iso);

const summary = (id: string, from: string, subject: string, snippet = subject): EmailSummary => ({
  id,
  from,
  subject,
  date: new Date("2026-10-24T04:00:00Z"),
  snippet,
});

const event = (title: string, start: string, end: string): CalendarEvent => ({
  sources: ["google"],
  title,
  start: new Date(start),
  end: new Date(end),
  allDay: false,
  location: "",
  attendees: 0,
});

class FakeMail implements EmailBackend {
  readonly source = "google" as const;
  readonly drafts: { to: string; subject: string; body: string }[] = [];
  readonly sent: { to: string; subject: string; body: string }[] = [];
  watchCalls = 0;
  private token = 0;
  private readonly pending: EmailSummary[] = [];

  push(email: EmailSummary): void {
    this.pending.push(email);
  }

  async search(): Promise<EmailSummary[]> {
    return [];
  }

  async read(): Promise<never> {
    throw new Error("not used");
  }

  async draft(email: { to: string; subject: string; body: string }): Promise<void> {
    this.drafts.push(email);
  }

  async send(email: { to: string; subject: string; body: string }): Promise<void> {
    this.sent.push(email);
  }

  async watch(cursor: string | null): Promise<EmailWatch> {
    this.watchCalls += 1;
    this.token += 1;
    const nextCursor = `c${this.token}`;
    if (cursor === null) {
      this.pending.splice(0);
      return { nextCursor, items: [] };
    }
    return { nextCursor, items: this.pending.splice(0) };
  }
}

class FakeCalendar implements CalendarBackend {
  readonly source = "google" as const;
  readonly events: CalendarEvent[] = [];
  readonly pending: CalendarEvent[] = [];
  watchCalls = 0;
  private token = 0;

  async list(): Promise<CalendarEvent[]> {
    return this.events;
  }

  async create(): Promise<void> {}

  async watch(tokens: Record<string, string> | null): Promise<CalendarWatch> {
    this.watchCalls += 1;
    this.token += 1;
    const next = { google: `s${this.token}` };
    if (tokens === null) {
      this.pending.splice(0);
      return { tokens: next, events: [] };
    }
    return { tokens: next, events: this.pending.splice(0) };
  }
}

const json = (value: Record<string, unknown>) => say(JSON.stringify(value));

describe("proactive watcher", () => {
  let rig: Rig;
  let clock: FakeClock;
  let mail: FakeMail;
  let calendar: FakeCalendar;

  beforeEach(async () => {
    rig = new Rig();
    clock = new FakeClock(at("2026-10-24T10:00:00+05:30"));
    mail = new FakeMail();
    calendar = new FakeCalendar();
    await rig.open();
  });
  afterEach(() => rig.close());

  const boot = async () => {
    await rig.boot({
      now: clock.now,
      setTimer: clock.setTimer,
      timeZone: ZONE,
      email: { backend: mail, timezone: ZONE },
      calendar: { timezone: ZONE, backends: { calendar: [calendar], contacts: [] } },
    });
    rig.model.enqueue(say("Hi."));
    rig.channel.push(inbound("hello", "hi"));
    await rig.channel.sentCount(1);
    rig.channel.sent.length = 0;
    rig.model.requests.length = 0;
    rig.logs.length = 0;
  };

  const until = async (check: () => boolean) => {
    for (let waited = 0; !check(); waited += 20) {
      if (waited > 5000) assert.fail("timed out waiting");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const baseline = async () => {
    await clock.advance(MIN);
    await until(() => mail.watchCalls >= 1 && calendar.watchCalls >= 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
  };

  const tick = async () => {
    await clock.advance(MIN);
    await new Promise((resolve) => setTimeout(resolve, 80));
  };

  const chat = async (id: string, text: string, ...replies: Reply[]) => {
    const before = rig.channel.sent.length;
    rig.model.enqueue(...replies);
    rig.channel.push(inbound(id, text));
    await rig.channel.sentCount(before + 1);
  };

  it("watches incrementally, sends one check-model text for a new mail, drafts, and never repeats it", opts, async () => {
    await boot();
    await baseline();
    assert.equal(rig.model.requests.length, 0, "baseline calls no model");
    assert.equal(rig.texts().length, 0);
    mail.push(summary("m1", "Client <client@example.test>", "Proposal approval"));
    rig.model.enqueue(
      json({
        worth: true,
        reason: "client replied",
        text: "The client replied about the proposal.",
        draft: { to: "client@example.test", subject: "Re: Proposal approval", body: "Thanks, works for me." },
      }),
    );
    await tick();
    await until(() => rig.texts().length === 1);
    assert.equal(rig.texts()[0], "The client replied about the proposal.");
    assert.equal(rig.model.requests[0]?.model, "tether-check");
    assert.match(JSON.stringify(rig.model.requests[0]?.messages), /Proposal approval/);
    assert.deepEqual(mail.drafts, [{ to: "client@example.test", subject: "Re: Proposal approval", body: "Thanks, works for me." }]);
    assert.equal(mail.sent.length, 0);
    assert.ok(rig.logs.some((entry) => entry.event === "proactive_texted" && entry.fields.items === 1));

    mail.push(summary("m1", "Client <client@example.test>", "Proposal approval"));
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.id === "m1" && entry.fields.reason === "duplicate"));
    assert.equal(rig.model.requests.length, 1);
    assert.equal(rig.texts().length, 1);
  });

  it("logs a skipped mail with its reason and sends nothing when the check says it is not worth a text", opts, async () => {
    await boot();
    await baseline();
    mail.push(summary("m2", "news@example.test", "Weekly sale"));
    rig.model.enqueue(json({ worth: false, reason: "newsletter" }));
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.id === "m2"));
    assert.equal(rig.texts().length, 0);
    assert.ok(rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.id === "m2" && entry.fields.reason === "newsletter"));
  });

  it("logs a check-model budget failure, skips the item and keeps watching", opts, async () => {
    await boot();
    await baseline();
    mail.push(summary("bad", "client@example.test", "Budget test"));
    rig.model.enqueue(budget());
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_model_failed"));
    assert.ok(rig.logs.some((entry) => entry.event === "proactive_model_failed" && entry.fields.reason === "budget_exceeded"));
    assert.ok(rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.id === "bad" && entry.fields.reason === "budget_exceeded"));
    assert.equal(rig.texts().length, 0);
    mail.push(summary("good", "asha@example.test", "After failure"));
    rig.model.enqueue(json({ worth: true, reason: "useful", text: "Back after a failed check." }));
    await tick();
    await until(() => rig.texts().length === 1);
    assert.equal(rig.texts()[0], "Back after a failed check.");
  });

  it("keeps quiet during quiet hours without calling the check model", opts, async () => {
    clock = new FakeClock(at("2026-10-24T23:00:00+05:30"));
    await boot();
    await baseline();
    mail.push(summary("q1", "asha@example.test", "Tonight"));
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.id === "q1" && entry.fields.reason === "quiet_hours"));
    assert.equal(rig.model.requests.length, 0);
    assert.equal(rig.texts().length, 0);
  });

  it("caps proactive texts per day and changes the limit with proactive_set", opts, async () => {
    await boot();
    await baseline();
    await chat("s1", "at most one proactive text a day", call("proactive_set", { dailyLimit: 1 }), say("Saved."));
    mail.push(summary("d1", "asha@example.test", "First"));
    rig.model.enqueue(json({ worth: true, reason: "useful", text: "First proactive text." }));
    await tick();
    await until(() => rig.texts().length === 2);
    const checks = rig.model.requests.filter((request) => request.model === "tether-check").length;
    assert.equal(checks, 1);
    mail.push(summary("d2", "asha@example.test", "Second"));
    rig.model.enqueue(json({ worth: true, reason: "useful", text: "Second proactive text." }));
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.id === "d2" && entry.fields.reason === "daily_limit"));
    assert.equal(rig.model.requests.filter((request) => request.model === "tether-check").length, 1);
    assert.equal(rig.texts().length, 2);
  });

  it("survives a restart: the durable watcher resumes and does not repeat a sent item", opts, async () => {
    await boot();
    await baseline();
    mail.push(summary("m1", "client@example.test", "First"));
    rig.model.enqueue(json({ worth: true, reason: "useful", text: "First proactive text." }));
    await tick();
    await until(() => rig.texts().length === 1);
    const checks = rig.model.requests.filter((request) => request.model === "tether-check").length;
    await rig.tether?.stop();
    rig.channel = new FakeChannel();
    await clock.restart(2 * MIN);
    await rig.boot({
      now: clock.now,
      setTimer: clock.setTimer,
      timeZone: ZONE,
      email: { backend: mail, timezone: ZONE },
      calendar: { timezone: ZONE, backends: { calendar: [calendar], contacts: [] } },
    });
    mail.push(summary("m2", "client@example.test", "Second while down"));
    rig.model.enqueue(json({ worth: true, reason: "useful", text: "Second proactive text after restart." }));
    await clock.advance(MIN);
    await until(() => rig.texts().length === 1);
    assert.equal(rig.texts()[0], "Second proactive text after restart.");
    assert.equal(rig.model.requests.filter((request) => request.model === "tether-check").length, checks + 1);
    mail.push(summary("m1", "client@example.test", "First"));
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.id === "m1" && entry.fields.reason === "duplicate"));
    assert.equal(rig.texts().length, 1);
  });

  it("saves, lists, cancels and watches follow-ups and deadlines", opts, async () => {
    await boot();
    await baseline();
    await chat(
      "f1",
      "waiting on the client to approve the proposal, due in 30 minutes",
      call("followup_add", { text: "waiting on the client to approve the proposal", match: "proposal", inMinutes: 30 }),
      say("Saved."),
    );
    await chat("f2", "list follow-ups", call("followup_list", {}), say("Listed."));
    assert.match(JSON.stringify(rig.model.requests[3]?.messages), /f1: waiting on the client to approve the proposal/);
    rig.model.enqueue(json({ worth: true, reason: "deadline near", text: "The client proposal deadline is coming up." }));
    await tick();
    await until(() => rig.texts().length === 3);
    assert.equal(rig.texts()[2], "The client proposal deadline is coming up.");
    assert.match(JSON.stringify(rig.model.requests.find((request) => request.model === "tether-check")?.messages), /Deadlines due soon/);
    assert.match(JSON.stringify(rig.model.requests.find((request) => request.model === "tether-check")?.messages), /saved follow-ups/);
    mail.push(summary("m3", "client@example.test", "Re: Proposal"));
    rig.model.enqueue(json({ worth: true, reason: "awaited mail", text: "The client wrote back about the proposal." }));
    await tick();
    await until(() => rig.texts().length === 4);
    assert.equal(rig.texts()[3], "The client wrote back about the proposal.");
    await chat("f3", "cancel followup f1", call("followup_cancel", { id: "f1" }), say("Cancelled."));
    assert.match(JSON.stringify(rig.model.requests.at(-1)?.messages), /Cancelled f1/);
  });

  it("sees a schedule clash, texts once about it and saves a draft without sending", opts, async () => {
    await boot();
    await baseline();
    calendar.events.push(event("Team meeting", "2026-10-24T10:00:00+05:30", "2026-10-24T11:00:00+05:30"));
    calendar.pending.push(event("Flight lands", "2026-10-24T10:30:00+05:30", "2026-10-24T11:30:00+05:30"));
    rig.model.enqueue(
      json({
        worth: true,
        reason: "clash",
        text: "Flight lands at 10:30 during your 10:00 Team meeting.",
        draft: { to: "airline@example.test", subject: "Move flight", body: "Can we move this flight?" },
      }),
    );
    await tick();
    await until(() => rig.texts().length === 1);
    const prompt = JSON.stringify(rig.model.requests[0]?.messages);
    assert.match(prompt, /Flight lands/);
    assert.match(prompt, /Team meeting/);
    assert.equal(mail.drafts.length, 1);
    assert.equal(mail.sent.length, 0);
    calendar.pending.push(event("Flight lands", "2026-10-24T10:30:00+05:30", "2026-10-24T11:30:00+05:30"));
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.reason === "duplicate"));
    assert.equal(rig.texts().length, 1);
  });

  it("drops a due follow-up and new mail while STOP is on, and does not catch up after RESUME", opts, async () => {
    await boot();
    await baseline();
    await chat(
      "f1",
      "waiting on client in a minute",
      call("followup_add", { text: "waiting on client", inMinutes: 1 }),
      say("Saved."),
    );
    mail.push(summary("s1", "client@example.test", "During stop"));
    rig.channel.push(inbound("stop1", "STOP"));
    await until(() => rig.texts().includes(STOPPED_TEXT));
    await tick();
    await until(() => rig.logs.some((entry) => entry.event === "proactive_skipped" && entry.fields.kind === "followup" && entry.fields.reason === "stopped"));
    assert.equal(rig.model.requests.filter((request) => request.model === "tether-check").length, 0, "no check while stopped");
    rig.channel.push(inbound("resume1", "RESUME"));
    await until(() => rig.texts().includes("Resumed."));
    await tick();
    await tick();
    assert.equal(rig.model.requests.filter((request) => request.model === "tether-check").length, 0);
    assert.equal(rig.texts().filter((text) => text !== STOPPED_TEXT && text !== "Resumed." && text !== "Saved.").length, 0);
  });
});
