# Routines

A routine runs an instruction on a schedule and texts the answer: `routine_set`, `routine_list`, `routine_cancel`.

## Sub-features
- Sets a routine from a text and runs it on the schedule.
- Runs again the next day, across a restart before the second run.
- Skips a run that is hours late, and one that comes due while STOP is on.
- Lists and cancels a routine; a cancelled routine runs no more.
- Refuses more routines than the cap in the README.

## How to get to it (user POV)
Text "every day at 06:32 check my inbox for invoices and text me the total", then wait for the run.

## Driving it with the rig
`node --no-warnings --test --test-reporter=spec tests/routines.test.ts`
End state: 7 tests `✔`. The rig uses a fake clock and timer, so no drive waits for real time.

## Gotchas
The model script is consumed in request order: queue the reply for a routine's run after the reply for the text that set it.
