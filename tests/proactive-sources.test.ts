import assert from "node:assert/strict";
import { it } from "node:test";
import { gmailBackend } from "../src/email/gmail.ts";
import { googleBackends } from "../src/calendar/google.ts";
import { CLIENT_ID, CLIENT_SECRET, FakeGoogle, REFRESH_TOKEN } from "./calendar/fake-google.ts";

const ZONE = "Asia/Kolkata";
const CONFIG = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_TOKEN };

it("gmail watch baselines, reads messageAdded history incrementally and skips sent and draft mail", async () => {
  const google = new FakeGoogle();
  await google.start();
  try {
    google.historyId = "100";
    const backend = gmailBackend(CONFIG, { tokenUrl: `${google.url}token`, gmailRoot: google.url });
    assert.deepEqual(await backend.watch?.(null), { nextCursor: "100", items: [] });
    google.messagesById = {
      m1: {
        id: "m1",
        snippet: "Can we do noon?",
        internalDate: "1797560702000",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "Asha <asha@example.test>" },
            { name: "Subject", value: "Lunch" },
          ],
        },
      },
      sent: {
        id: "sent",
        snippet: "sent",
        internalDate: "1797560802000",
        payload: { headers: [{ name: "Subject", value: "Sent copy" }] },
      },
    };
    google.history = [
      {
        messagesAdded: [
          { message: { id: "m1", threadId: "t1", labelIds: ["INBOX", "UNREAD"] } },
          { message: { id: "sent", threadId: "t2", labelIds: ["SENT"] } },
        ],
      },
    ];
    google.historyId = "105";
    const found = await backend.watch?.("100");
    assert.deepEqual(found, {
      nextCursor: "105",
      items: [{ id: "m1", from: "Asha <asha@example.test>", to: "", subject: "Lunch", date: new Date(1797560702000), snippet: "Can we do noon?" }],
    });
    const history = google.seen.find((entry) => entry.path === "/gmail/v1/users/me/history");
    assert.equal(history?.query.get("startHistoryId"), "100");
    assert.equal(history?.query.getAll("historyTypes").join(","), "messageAdded");
    assert.equal(history?.query.get("maxResults"), "500");
    const item = google.seen.find((entry) => entry.path === "/gmail/v1/users/me/messages/m1");
    assert.equal(item?.query.get("format"), "metadata");
    assert.deepEqual(item?.query.getAll("metadataHeaders"), ["From", "Subject"]);
  } finally {
    await google.stop();
  }
});

it("calendar watch baselines with a full sync, then reads only syncToken changes and ignores cancelled events", async () => {
  const google = new FakeGoogle();
  await google.start();
  try {
    google.calendarSyncToken = "s1";
    google.eventsByCalendar = {
      primary: [
        { summary: "Old", start: { dateTime: "2026-10-24T10:00:00+05:30" }, end: { dateTime: "2026-10-24T11:00:00+05:30" } },
      ],
    };
    const backend = googleBackends(CONFIG, ZONE, { tokenUrl: `${google.url}token`, calendarRoot: google.url }).calendar[0]!;
    assert.deepEqual(await backend.watch?.(null), { tokens: { primary: "s1", family: "s1" }, events: [] });
    const first = google.seen.find((entry) => entry.path === "/calendar/v3/calendars/primary/events");
    assert.equal(first?.query.get("syncToken"), null);
    assert.equal(first?.query.get("singleEvents"), "true");

    google.eventsByCalendar = {
      primary: [
        { summary: "New meeting", start: { dateTime: "2026-10-24T12:00:00+05:30" }, end: { dateTime: "2026-10-24T13:00:00+05:30" } },
        { summary: "Cancelled", status: "cancelled", start: { dateTime: "2026-10-24T12:00:00+05:30" }, end: { dateTime: "2026-10-24T13:00:00+05:30" } },
      ],
    };
    google.eventSyncToken = { primary: "s2", family: "s3" };
    const changed = await backend.watch?.({ primary: "s1", family: "s1" });
    assert.deepEqual(changed, {
      tokens: { primary: "s2", family: "s3" },
      events: [
        {
          sources: ["google"],
          title: "New meeting",
          start: new Date("2026-10-24T12:00:00+05:30"),
          end: new Date("2026-10-24T13:00:00+05:30"),
          allDay: false,
          location: "",
          attendees: 0,
        },
      ],
    });
    const incremental = google.seen.filter((entry) => entry.path === "/calendar/v3/calendars/primary/events");
    assert.equal(incremental.at(-1)?.query.get("syncToken"), "s1");
    assert.equal(incremental.at(-1)?.query.get("singleEvents"), null);
  } finally {
    await google.stop();
  }
});
