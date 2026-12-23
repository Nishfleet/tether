import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { STOPPED_TEXT } from "../src/app.ts";
import { nextRunAt, ROUTINE_LIMIT } from "../src/routines.ts";
import { FakeClock } from "./clock.ts";
import { FakeChannel, call, inbound, say } from "./helpers.ts";
import { Rig } from "./rig.ts";

const opts = { timeout: 30000 };
const ZONE = "Asia/Kolkata";
const MIN = 60_000;
const at = (iso: string) => Date.parse(iso);

const INSTRUCTION = "check my inbox for invoices and text me the total";

describe("routines", () => {
  let rig: Rig;
  let clock: FakeClock;
  beforeEach(async () => {
    rig = new Rig();
    clock = new FakeClock(at("2026-10-24T06:30:00+05:30"));
    await rig.open();
  });
  afterEach(() => rig.close());

  const boot = (extra: Parameters<Rig["boot"]>[0] = {}) => rig.boot({ now: clock.now, setTimer: clock.setTimer, ...extra });

  const until = async (check: () => boolean) => {
    for (let waited = 0; !check(); waited += 20) {
      if (waited > 5000) assert.fail("timed out waiting");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const restart = async (down: number) => {
    const before = rig.channel.sent.map((entry) => entry.text);
    await rig.tether?.stop();
    rig.channel = new FakeChannel();
    await clock.restart(down);
    await boot();
    return before;
  };

  const setRoutine = async (time: string, extra: Record<string, unknown> = {}) => {
    rig.model.enqueue(call("routine_set", { instruction: INSTRUCTION, time, ...extra }), say("Set."));
    rig.channel.push(inbound("m1", `every day at ${time} ${INSTRUCTION}`));
    await rig.channel.sentCount(1);
  };

  const toolResults = () => JSON.stringify(rig.model.requests.at(-1)?.messages ?? []);

  it("computes the next run in the owner's zone", () => {
    const from = at("2026-10-24T06:30:00+05:30");
    assert.equal(nextRunAt(from, [0, 1, 2, 3, 4, 5, 6], "09:00", ZONE), at("2026-10-24T09:00:00+05:30"));
    assert.equal(nextRunAt(from, [1, 2, 3, 4, 5], "09:00", ZONE), at("2026-10-26T09:00:00+05:30"));
    assert.equal(nextRunAt(from, [1, 5], "09:00", ZONE), at("2026-10-26T09:00:00+05:30"));
    assert.equal(nextRunAt(at("2026-10-24T09:00:00+05:30"), [1, 5], "09:00", ZONE), at("2026-10-26T09:00:00+05:30"));
    assert.equal(nextRunAt(at("2026-10-26T09:00:00+05:30"), [1, 5], "09:00", ZONE), at("2026-10-30T09:00:00+05:30"));
  });

  it("runs the instruction on the schedule and texts the answer", opts, async () => {
    await boot();
    await setRoutine("06:32");
    rig.model.enqueue(say("Invoices total: 42 rupees."));
    assert.match(toolResults(), /Routine rt1 set: every day at 06:32 \(Asia\/Kolkata\)/);
    await clock.advance(2 * MIN);
    await until(() => rig.texts().includes("Invoices total: 42 rupees."));
    assert.deepEqual(rig.texts(), ["Set.", "Invoices total: 42 rupees."]);
    assert.match(JSON.stringify(rig.model.requests.at(-1)?.messages), /check my inbox for invoices/);
  });

  it("runs a routine set for an instant two minutes out", opts, async () => {
    await boot();
    rig.model.enqueue(call("routine_set", { instruction: INSTRUCTION, at: "2026-10-24T06:32:00+05:30" }), say("Set."));
    rig.channel.push(inbound("m1", "check my inbox in two minutes"));
    await rig.channel.sentCount(1);
    rig.model.enqueue(say("Invoices total: 42 rupees."));
    await clock.advance(2 * MIN);
    await until(() => rig.texts().includes("Invoices total: 42 rupees."));
  });

  it("runs again the next day, across a restart before the second run", opts, async () => {
    await boot();
    await setRoutine("06:32");
    rig.model.enqueue(say("First run."));
    await clock.advance(2 * MIN);
    await until(() => rig.texts().includes("First run."));
    rig.model.enqueue(say("Second run."));
    const before = await restart(24 * 60 * MIN - 2 * MIN);
    await clock.advance(2 * MIN);
    await until(() => rig.texts().includes("Second run."));
    assert.deepEqual([...before, ...rig.texts()], ["Set.", "First run.", "Second run."]);
    assert.ok(rig.logs.some((entry) => entry.event === "routine_run" && entry.fields.run === 1), "the second run is logged");
  });

  it("skips a run that is hours late", opts, async () => {
    await boot();
    await setRoutine("06:32");
    rig.model.enqueue(say("Late run."));
    const before = await restart(4 * 60 * MIN);
    await clock.advance(1 * MIN);
    assert.ok(![...before, ...rig.texts()].includes("Late run."), "a run more than three hours late is skipped");
    assert.ok(rig.logs.some((entry) => entry.event === "routine_skipped" && entry.fields.reason === "late"));
  });

  it("runs nothing while STOP is on", opts, async () => {
    await boot();
    await setRoutine("06:32");
    rig.model.enqueue(say("Should not run."));
    rig.channel.push(inbound("m2", "STOP"));
    await until(() => rig.texts().includes(STOPPED_TEXT));
    await clock.advance(2 * MIN);
    assert.deepEqual(rig.texts().slice(2), [], "nothing is texted while stopped");
    assert.ok(rig.logs.some((entry) => entry.event === "routine_skipped" && entry.fields.reason === "stopped"));
  });

  it("lists and cancels a routine, and a cancelled routine runs no more", opts, async () => {
    await boot();
    await setRoutine("06:32");
    rig.model.enqueue(call("routine_list", {}), say("Listed."));
    rig.channel.push(inbound("m2", "what routines do I have?"));
    await until(() => rig.texts().includes("Listed."));
    assert.match(toolResults(), /rt1: every day at 06:32 \(Asia\/Kolkata\) - check my inbox for invoices/);
    rig.model.enqueue(call("routine_cancel", { id: "rt1" }), say("Cancelled."));
    rig.channel.push(inbound("m3", "cancel routine rt1"));
    await until(() => rig.texts().includes("Cancelled."));
    await clock.advance(2 * MIN);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(rig.texts().slice(3), [], "a cancelled routine runs no more");
  });

  it("refuses more routines than the cap in the README", opts, async () => {
    await boot();
    for (let index = 1; index <= ROUTINE_LIMIT; index += 1) {
      rig.model.enqueue(call("routine_set", { instruction: `routine ${index}`, time: "06:32" }), say("Set."));
      rig.channel.push(inbound(`m${index}`, `set routine ${index}`));
      await rig.channel.sentCount(index);
    }
    rig.model.enqueue(call("routine_set", { instruction: "one too many", time: "06:32" }), say("Refused."));
    rig.channel.push(inbound("m100", "one too many"));
    await rig.channel.sentCount(ROUTINE_LIMIT + 1);
    assert.match(toolResults(), /Too many routines/);
  });
});
