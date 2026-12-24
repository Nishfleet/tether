# Activity report

`activity_report` answers what Tether did today and what is still pending, reading the transcript and the durable tasks rather than keeping a second record.

## Sub-features
- Lists today's tools run, texts sent and drafts made, in order.
- Lists pending reminders, the morning brief and questions waiting for a yes.
- The scan stops at the start of today, so a long history does not cost more.

## How to get to it (user POV)
Text "what did you do today?" or "what is pending?".

## Driving it with the rig
`node --no-warnings --test --test-reporter=spec tests/activity.test.ts`
End state: every test `✔`. The report is read from the tool result the model was given, so it is the text Tether saw.

## Gotchas
The done line of a reminder comes from the call arguments, not from the reminder tool's wording, so a change to that wording cannot blank it.
