# Proactive texts and follow-ups

Tether watches mail and calendar on a durable one-minute timer and texts first only when a cheap check model says an event is worth it: an awaited reply, a deadline near, or a schedule clash. Defaults are up to 4 texts a day and quiet hours 22:00-07:00 in `TETHER_TIMEZONE`.

## Sub-features
- Incremental Gmail history and Google Calendar sync-token reads baseline first and call no model when nothing new is there.
- A new mail or changed calendar event goes to the cheap check model (`TETHER_CHECK_MODEL_GROUP`, default `<TETHER_MODEL_GROUP>-check`), not the main model.
- The check model answers JSON (or `TEXT:`/`SKIP:` text) and can save an email draft; Tether never sends a proactive draft or texts anyone but the owner.
- A skipped item is logged with its id and reason, and a duplicate is never texted twice.
- `followup_add`, `followup_list` and `followup_cancel` save, list and cancel awaited things and deadlines; a matching mail or a deadline within an hour wakes the check.
- A new calendar event is shown with nearby events so a clash is texted once.
- `proactive_set` changes the daily limit and quiet hours; quiet hours and the daily limit block the check model.
- The watcher task survives a restart; STOP drops due follow-ups and new mail without catching up after RESUME.

## How to get to it (user POV)
Text Tether "waiting on the client to approve the proposal" or "only 1 proactive text a day", or wait for new mail or a changed calendar event.

## Driving it with the rig
`node --no-warnings --test --test-reporter=spec tests/proactive.test.ts`
`node --no-warnings --test --test-reporter=spec tests/proactive-sources.test.ts`
End state: every test `✔`. The rig uses fake mail and calendar backends plus a fake clock, so no drive waits for a real minute or account.

## Gotchas
The check model is stubbed through `FakeModel` on 127.0.0.1; real Google history and sync tokens are proven only against the fake Google API here.
